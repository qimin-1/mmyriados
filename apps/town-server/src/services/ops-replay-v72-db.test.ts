import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyChangePlan,
  createSensorRule,
  openOrBumpIncident,
  previewChangePlan,
  registerDeviceInstance,
  rollbackChangePlan,
  transitionDeviceInstance,
  transitionIncident,
} from './ops-v72-service.js';
import {
  appendWorldEvent,
  captureWorldSnapshot,
  confirmPrivacyAction,
  createBackupSet,
  createPrivacyAction,
  createRestoreCase,
  getObservationSummary,
  recordContinuityEvent,
  resumeRestoreCase,
  verifyOrDrillBackup,
} from './replay-backup-service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_wave4_ops_replay_test';

describe.runIf(Boolean(url))('Wave 4 ops, change plans, incidents, backups/restore, privacy, and replay', () => {
  let admin!: Pool;
  let pool!: Pool;
  let configStore!: SystemConfigStore;

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    configStore = new SystemConfigStore(pool);
    await seedMunicipalTown(pool, configStore);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('rejects stale change preview with 412 and protects manual overrides on rollback (F21, T70)', async () => {
    const prev = await previewChangePlan(pool, {
      actorRef: 'owner',
      baseRev: 1,
      diff: { endpoint: 'ep-new' },
      nodeIds: ['node-a', 'node-b', 'node-c'],
    });

    // Simulate new binding added after preview -> 412 CHANGE_PREVIEW_STALE
    await expect(
      applyChangePlan(pool, prev.plan.change_id, {
        previewDigest: prev.plan.digest,
        currentGraphRev: prev.currentGraphRev + 1,
      }),
    ).rejects.toMatchObject({ code: 'CHANGE_PREVIEW_STALE', status: 412 });

    // Partial failure on node-c after node-a and node-b applied
    const applied = await applyChangePlan(pool, prev.plan.change_id, {
      previewDigest: prev.plan.digest,
      failOnNodeId: 'node-c',
    });
    expect(applied.plan.state).toBe('FAILED');

    // Simulate manual edit on node-a before rollback
    await pool.query(
      `UPDATE change_steps SET manual_override_at = NOW() WHERE change_id = $1 AND node_id = 'node-a'`,
      [prev.plan.change_id],
    );
    const rb = await rollbackChangePlan(pool, prev.plan.change_id);
    expect(rb.rolledBackNodes).toEqual(['node-b']);
    expect(rb.skippedManualNodes).toEqual(['node-a']);
  });

  it('persists incident root_attempts, enforces restore drill/gap blocks, erases privacy bodies, and exposes read-only replay & observation (T35, T50, T55, T81)', async () => {
    // Incidents (D73)
    const inc1 = await openOrBumpIncident(pool, { fingerprint: 'err:upstream:429', severity: 'HIGH' });
    const inc2 = await openOrBumpIncident(pool, { fingerprint: 'err:upstream:429', evidenceItem: { code: 429 } });
    expect(inc1.incident_id).toBe(inc2.incident_id);
    expect(inc2.root_attempts).toBe(2);
    await transitionIncident(pool, inc1.incident_id, 'claim', { ownerRef: 'mayor' });
    const resolved = await transitionIncident(pool, inc1.incident_id, 'resolve');
    expect(resolved.status).toBe('RESOLVED');

    // Backups & restore cases (D74, D90, D91)
    const b = await createBackupSet(pool, { kind: 'FULL' });
    await verifyOrDrillBackup(pool, b.backup_id, 'drill');
    await recordContinuityEvent(pool, {
      stream: 'OUTBOUND',
      eventKey: 'c-1',
      kind: 'NOTIFY',
      subjectRef: 'msg-1',
      payload: { ok: true },
      copyRef: 'ext-copy-1',
    });

    const drillRestore = await createRestoreCase(pool, { backupId: b.backup_id, mode: 'DRILL' });
    await expect(resumeRestoreCase(pool, drillRestore.restore_id, {})).rejects.toMatchObject({
      code: 'DRILL_CANNOT_TAKEOVER',
      status: 409,
    });

    const lostRestore = await createRestoreCase(pool, {
      backupId: b.backup_id,
      mode: 'HOST_LOST',
      expectedContinuityCount: 5,
    });
    expect(lostRestore.state).toBe('PARTIAL');
    expect(lostRestore.blocked_scopes).toContain('UNCONFIRMED_WINDOW_DISPATCH');
    expect(lostRestore.blocked_scopes).toContain('EXCLUSIVE_PRIMARY_TAKEOVER');
    await expect(resumeRestoreCase(pool, lostRestore.restore_id, {})).rejects.toMatchObject({
      code: 'TAKEOVER_PROOF_REQUIRED',
    });
    const resumedPartial = await resumeRestoreCase(pool, lostRestore.restore_id, {
      takeoverRef: 'old-host-powered-off',
    });
    expect(resumedPartial.state).toBe('PARTIAL');

    // Privacy tombstone without body (D80)
    await pool.query(
      `INSERT INTO memories (namespace, category, content)
       VALUES ('kb:public', 'FACT', 'private-phone-13800138000-secret')`,
    );
    const priv = await createPrivacyAction(pool, {
      subjectRef: '13800138000',
      requestedBy: 'owner',
    });
    const donePriv = await confirmPrivacyAction(pool, String(priv['privacy_id']));
    expect(donePriv['status']).toBe('COMPLETED');
    expect(String(donePriv['tombstone_ref'])).toContain('tombstone:');
    const memCheck = await pool.query(`SELECT * FROM memories WHERE content ILIKE '%13800138000%'`);
    expect(memCheck.rowCount).toBe(0);

    // World events + snapshots (D75/D76) + observation summary (T81)
    await appendWorldEvent(pool, {
      sourceKey: 'we:1',
      type: 'ZONE_UPDATED',
      entityRef: 'zone.citadel',
      payload: { status: 'ONLINE' },
      sourceZoneId: 'zone.citadel',
    });
    const snap = await captureWorldSnapshot(pool, 1);
    expect(snap['checksum']).toBeTruthy();

    const obs = await getObservationSummary(pool, configStore as never);
    expect(obs['readOnly']).toBe(true);
    expect(obs['blindSpots']).toContain('NO_EXTERNAL_OBSERVER_CONFIGURED');

    // Devices & sensor rules
    const dev = await registerDeviceInstance(pool, {
      deviceId: 'pixel-1',
      deviceType: 'ANDROID_PIXEL_APP',
      label: 'Pixel Phone',
    });
    const pausedDev = await transitionDeviceInstance(pool, String(dev['instance_id']), 'PAUSED');
    expect(pausedDev['state']).toBe('PAUSED');
    const rule = await createSensorRule(pool, {
      name: 'offline-rule',
      conditions: { offlineSec: 120 },
    });
    expect(rule['name']).toBe('offline-rule');
  });
});
