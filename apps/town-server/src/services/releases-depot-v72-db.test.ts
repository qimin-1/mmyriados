import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelDepotUpload,
  completeDepotUpload,
  createDepotUpload,
  listArtifactRefs,
  previewDepotCleanup,
  putDepotUploadPart,
  revokeArtifactLink,
  shareArtifactLink,
} from './depot-v72-service.js';
import { createIntake, transitionIntake } from './intake-service.js';
import {
  activateZoneRelease,
  attachCapabilityWaiter,
  computeReleaseDigest,
  createOrGetFoundryBuild,
  recheckCapabilityReadiness,
  stageZoneRelease,
  transitionFoundryBuild,
  trialZoneRelease,
  verifyZoneRelease,
} from './release-readiness-service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_wave3_rel_depot_test';

describe.runIf(Boolean(url))('Wave 3 releases, capability readiness, shared build waiters, and depot links', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tmpDataDir = '';

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    await seedMunicipalTown(pool, new SystemConfigStore(pool));
    tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-town-w3-'));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
    if (tmpDataDir) await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('enforces three-gate readiness before release activation and resolves shared build waiters per intake state (F08, T53, T75)', async () => {
    const build = await createOrGetFoundryBuild(pool, {
      wishKey: 'wish:dedup-table',
      zoneId: 'zone.foundry',
    });

    const { intake: iCancelled } = await createIntake(pool, {
      sourceKind: 'API',
      rawRequest: 'dedup 1 (will cancel)',
      sourceKey: 'w3:intake:1',
    });
    const { intake: iAuthWait } = await createIntake(pool, {
      sourceKind: 'API',
      rawRequest: 'dedup 2 (waiting auth)',
      sourceKey: 'w3:intake:2',
    });
    const { intake: iActive } = await createIntake(pool, {
      sourceKind: 'API',
      rawRequest: 'dedup 3 (ready to bind)',
      sourceKey: 'w3:intake:3',
    });
    await transitionIntake(pool, iCancelled.intake_id, 'cancel', { reason: 'owner cancelled' });
    await transitionIntake(pool, iAuthWait.intake_id, 'waiting', { waitKind: 'AUTH' });
    await transitionIntake(pool, iActive.intake_id, 'waiting', { waitKind: 'CAPABILITY' });

    await attachCapabilityWaiter(pool, { intakeId: iCancelled.intake_id, buildId: build.build_id, expectedCapability: { cap: 'table.dedup' } });
    await attachCapabilityWaiter(pool, { intakeId: iAuthWait.intake_id, buildId: build.build_id, expectedCapability: { cap: 'table.dedup' } });
    await attachCapabilityWaiter(pool, { intakeId: iActive.intake_id, buildId: build.build_id, expectedCapability: { cap: 'table.dedup' } });

    const rel = await stageZoneRelease(pool, {
      zoneId: 'zone.foundry',
      semver: '1.0.0',
      source: { repo: 'local', ref: 'main' },
      digest: computeReleaseDigest({ v: 1 }),
      manifest: { capability: 'table.dedup' },
    });
    await verifyZoneRelease(pool, rel.release_id, 'verify-ok');
    await transitionFoundryBuild(pool, build.build_id, { status: 'READY', releaseId: rel.release_id });

    // Gate 1: trial missing -> activation blocked
    await expect(activateZoneRelease(pool, rel.release_id, 'table.dedup')).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_READY',
      status: 409,
    });

    // Gate 2: trial passes, but missing supervisor and subscription -> still blocked
    const tr = await trialZoneRelease(pool, rel.release_id, {
      passed: true,
      trialRef: 'trial-1',
      capability: 'table.dedup',
    });
    expect(tr.readiness.state).toBe('BLOCKED');
    await expect(activateZoneRelease(pool, rel.release_id, 'table.dedup')).rejects.toMatchObject({
      code: 'CAPABILITY_NOT_READY',
    });

    // Gate 3: supply supervisor + subscription receipt -> READY -> activate!
    const ready = await recheckCapabilityReadiness(pool, {
      releaseId: rel.release_id,
      capability: 'table.dedup',
      supervisorRef: 'mayor',
      subscriptionReceipts: [{ sub: 'zone.depot', rev: 1 }],
    });
    expect(ready.state).toBe('READY');

    const activated = await activateZoneRelease(pool, rel.release_id, 'table.dedup');
    expect(activated.release.state).toBe('ACTIVE');
    expect(activated.boundWaiters).toBe(1);

    const wRows = await pool.query<{ intake_id: string; status: string }>(
      `SELECT intake_id, status FROM capability_waiters WHERE build_id = $1`,
      [build.build_id],
    );
    const byIntake = new Map(wRows.rows.map((r) => [r.intake_id, r.status]));
    expect(byIntake.get(iCancelled.intake_id)).toBe('CANCELLED');
    expect(byIntake.get(iAuthWait.intake_id)).toBe('BLOCKED');
    expect(byIntake.get(iActive.intake_id)).toBe('RESOLVED');
  });

  it('supports resumable chunked uploads, per-recipient shares, selective revoke, and reference-protected cleanup (F07, T14, B22, B23)', async () => {
    const part1 = Buffer.from('row1,val1\n', 'utf8');
    const part2 = Buffer.from('row2,val2\n', 'utf8');
    const full = Buffer.concat([part1, part2]);
    const sha = crypto.createHash('sha256').update(full).digest('hex');

    const up = await createDepotUpload(pool, tmpDataDir, {
      fileName: 'data.csv',
      mimeType: 'text/csv',
      expectedBytes: full.byteLength,
      partBytes: part1.byteLength,
      expectedSha256: sha,
    });
    await putDepotUploadPart(pool, tmpDataDir, up.upload_id, 1, part1);
    await putDepotUploadPart(pool, tmpDataDir, up.upload_id, 2, part2);
    const done = await completeDepotUpload(pool, tmpDataDir, up.upload_id, 'mayor');
    expect(done.artifactUri).toContain(sha);

    // Two independent shares from same content; revoking recipient A keeps recipient B active (T14 / B23)
    const shareA = await shareArtifactLink(pool, done.link.link_id, 'agent:worker-1');
    const shareB = await shareArtifactLink(pool, done.link.link_id, 'agent:worker-2');
    await revokeArtifactLink(pool, shareA.link_id);

    const refs = await listArtifactRefs(pool, done.artifactUri);
    expect(refs.activeLinks.some((l) => l.link_id === shareA.link_id)).toBe(false);
    expect(refs.activeLinks.some((l) => l.link_id === shareB.link_id)).toBe(true);

    // Reference protection blocks cleanup on aged artifact while active link exists (F07)
    await pool.query(
      `UPDATE depot_artifacts SET created_at = NOW() - INTERVAL '10 days' WHERE artifact_uri = $1`,
      [done.artifactUri],
    );
    const cleanPrev = await previewDepotCleanup(pool);
    expect(cleanPrev.protectedUris).toContain(done.artifactUri);

    // Cancelled upload removes scratch parts
    const cancelledUp = await createDepotUpload(pool, tmpDataDir, {
      fileName: 'tmp.bin',
      expectedBytes: 10,
    });
    const cRes = await cancelDepotUpload(pool, tmpDataDir, cancelledUp.upload_id);
    expect(cRes.state).toBe('CANCELLED');
  });
});
