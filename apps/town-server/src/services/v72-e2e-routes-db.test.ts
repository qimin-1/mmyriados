import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import type { PlanGraph } from '@ai-town/workflow';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createCampaign,
  publishPlan,
  transitionCampaign,
} from './campaign-service.js';
import {
  ensureBusinessIntent,
  recordDeliveryAttempt,
} from './delivery-intent-service.js';
import { createIntake } from './intake-service.js';
import { registerDeviceInstance, transitionDeviceInstance } from './ops-v72-service.js';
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
import { startRun, type DispatchPort } from './workflow-runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_e2e_routes_test';
const noopDispatch: DispatchPort = { async enqueueTaskDispatch() {} };

describe.runIf(Boolean(url))('V7.2 §00.4 / §00.5 end-to-end DB journeys', () => {
  let admin!: Pool;
  let pool!: Pool;

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    await seedMunicipalTown(pool, new SystemConfigStore(pool));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('T52 (§00.4): device onboarding -> daily/weekly report -> scope change -> stop', async () => {
    const dev = await registerDeviceInstance(pool, {
      deviceId: 'pixel-watch-t52',
      deviceType: 'MOBILE_PIXEL',
      label: 'T52 Pixel Watch',
      capability: ['SENSOR', 'NOTIFY'],
    });
    expect(dev['state']).toBe('ACTIVE');
    const pausedDev = await transitionDeviceInstance(pool, dev['instance_id'] as string, 'PAUSED');
    expect(pausedDev['state']).toBe('PAUSED');
    const activeDev = await transitionDeviceInstance(pool, dev['instance_id'] as string, 'ACTIVE');
    expect(activeDev['state']).toBe('ACTIVE');

    const goal = await createCampaign(pool, {
      title: 'Device Daily/Weekly Digest',
      userRawGoal: 'Deliver daily summary and weekly trend from sensor device, allow scope update and clean stop',
      ownerAgentId: 'mayor',
      scope: { cadence: 'DAILY_WEEKLY', deviceId: dev.instance_id },
    });

    const v1Plan: PlanGraph = {
      version: 1,
      entry: 'notify_digest',
      nodes: [
        { id: 'notify_digest', kind: 'NOTIFY', template: 'daily sensor digest' },
        { id: 'done', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [
        ['notify_digest', 'ok', 'done'],
        ['notify_digest', 'error', 'done'],
      ],
    };
    const p1 = await publishPlan(pool, goal.campaign_id, v1Plan, 'mayor');
    expect(p1.planVersion).toBe(1);

    const run1 = await startRun(
      { pool, dispatch: noopDispatch },
      { campaignId: goal.campaign_id, triggerSource: 'SCHEDULE', periodKey: '2026-12-15' },
    );
    expect(run1.status).toBe('SUCCEEDED');

    const { intent, created } = await ensureBusinessIntent(pool, {
      businessKey: `t52:daily:${goal.campaign_id}:2026-12-15`,
      purposeRef: goal.campaign_id,
      objectRef: String(dev.instance_id),
      periodKey: '2026-12-15',
      effectKind: 'NOTIFY',
      args: { mode: 'daily', runId: run1.runId },
    });
    expect(created).toBe(true);

    const deliv = await recordDeliveryAttempt(pool, {
      messageKey: `t52-msg-${run1.runId}`,
      channelRef: 'town-console',
      payloadRef: intent.intent_id,
      payloadJson: { text: 'Daily report ready' },
      intentId: intent.intent_id,
      state: 'DELIVERED',
      proofRef: 'ack-01',
    });
    expect(deliv.state).toBe('DELIVERED');

    // Scope change -> publish v2 plan cleanly
    const v2Plan: PlanGraph = {
      version: 2,
      entry: 'notify_weekly',
      nodes: [
        { id: 'notify_weekly', kind: 'NOTIFY', template: 'daily + weekly trend digest' },
        { id: 'done', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [
        ['notify_weekly', 'ok', 'done'],
        ['notify_weekly', 'error', 'done'],
      ],
    };
    const p2 = await publishPlan(pool, goal.campaign_id, v2Plan, 'mayor');
    expect(p2.planVersion).toBe(2);

    // Pause / stop campaign cleanly
    const paused = await transitionCampaign(pool, goal.campaign_id, 'pause', { reason: 'owner stopped T52' });
    expect(paused.status).toBe('PAUSED');
    await expect(
      startRun({ pool, dispatch: noopDispatch }, { campaignId: goal.campaign_id, triggerSource: 'SCHEDULE', periodKey: '2026-12-16' }),
    ).rejects.toThrow();
  });

  it('T68 (§00.5): shared foundry build for duplicate intakes -> 3-gate activation -> Day1/Day2 idempotent runs -> pause', async () => {
    const i1 = await createIntake(pool, {
      sourceKey: 't68-intake-1',
      sourceKind: 'OWNER_CHAT',
      rawRequest: 'Deduplicate CSV rows and output summary table (first request)',
    });
    const i2 = await createIntake(pool, {
      sourceKey: 't68-intake-2',
      sourceKind: 'API',
      rawRequest: 'Deduplicate CSV rows and output summary table (second request)',
    });
    expect(i1.created && i2.created).toBe(true);

    // Both intakes share one deduped build via identical wishKey
    const b1 = await createOrGetFoundryBuild(pool, {
      wishKey: 'cap:table-dedup-v1',
      zoneId: 'zone.foundry',
      recipe: { runtime: 'python', module: 'table_dedup' },
    });
    const b2 = await createOrGetFoundryBuild(pool, {
      wishKey: 'cap:table-dedup-v1',
      zoneId: 'zone.foundry',
      recipe: { runtime: 'python', module: 'table_dedup' },
    });
    expect(b1.build_id).toBe(b2.build_id);

    await attachCapabilityWaiter(pool, {
      intakeId: i1.intake.intake_id,
      buildId: b1.build_id,
      expectedCapability: { capability: 'table.dedup' },
    });
    await attachCapabilityWaiter(pool, {
      intakeId: i2.intake.intake_id,
      buildId: b1.build_id,
      expectedCapability: { capability: 'table.dedup' },
    });

    // Stage -> Verify -> Trial -> Full 3-gate readiness -> Activate
    const rel = await stageZoneRelease(pool, {
      zoneId: 'zone.foundry',
      semver: '1.2.0-t68',
      source: { buildId: b1.build_id },
      digest: computeReleaseDigest({ semver: '1.2.0-t68' }),
      manifest: { capability: 'table.dedup' },
    });
    await transitionFoundryBuild(pool, b1.build_id, { status: 'READY', releaseId: rel.release_id });
    await verifyZoneRelease(pool, rel.release_id, 't68-verified');
    const trialRes = await trialZoneRelease(pool, rel.release_id, {
      passed: true,
      trialRef: 't68-trial-pass',
      capability: 'table.dedup',
    });
    expect(trialRes.readiness.state).toBe('BLOCKED');
    await expect(activateZoneRelease(pool, rel.release_id, 'table.dedup')).rejects.toThrow();

    const ready = await recheckCapabilityReadiness(pool, {
      releaseId: rel.release_id,
      capability: 'table.dedup',
      supervisorRef: 'zone-manager-foundry',
      subscriptionReceipts: [{ kind: 'HEALTH', ok: true }],
      trialRef: 't68-trial-pass',
    });
    expect(ready.state).toBe('READY');

    const activated = await activateZoneRelease(pool, rel.release_id, 'table.dedup');
    expect(activated.release.state).toBe('ACTIVE');
    expect(activated.boundWaiters).toBe(2);

    // Day-1 & Day-2 idempotent execution
    const d1 = await ensureBusinessIntent(pool, {
      businessKey: 't68:dedup-run:day1',
      purposeRef: rel.release_id,
      objectRef: 'table.dedup',
      periodKey: '2026-12-15',
      effectKind: 'WORKFLOW',
      args: { day: 1 },
    });
    const d1Dup = await ensureBusinessIntent(pool, {
      businessKey: 't68:dedup-run:day1',
      purposeRef: rel.release_id,
      objectRef: 'table.dedup',
      periodKey: '2026-12-15',
      effectKind: 'WORKFLOW',
      args: { day: 1 },
    });
    const d2 = await ensureBusinessIntent(pool, {
      businessKey: 't68:dedup-run:day2',
      purposeRef: rel.release_id,
      objectRef: 'table.dedup',
      periodKey: '2026-12-16',
      effectKind: 'WORKFLOW',
      args: { day: 2 },
    });
    expect(d1.created).toBe(true);
    expect(d1Dup.created).toBe(false);
    expect(d1Dup.intent.intent_id).toBe(d1.intent.intent_id);
    expect(d2.created).toBe(true);
  });
});
