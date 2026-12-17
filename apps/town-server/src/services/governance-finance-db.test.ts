import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeEmergencyStop } from './emergency-stop.js';
import {
  createSpendMandate,
  getMandateUsage,
  reconcileQuotaStatement,
  reserveModelRequest,
  reviseSpendMandate,
  setModelPrice,
  settleModelRequest,
  transitionSpendMandate,
} from './finance-service.js';
import {
  createPolicyGrant,
  getTownControlState,
  listConfigHistory,
  listEffectivePermissions,
  previewConfigPatch,
  previewTownResume,
  recordRevisionHistory,
  restoreConfigRevision,
  revokePolicyGrant,
} from './governance-service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_wave2_gov_fin_test';

describe.runIf(Boolean(url))('Wave 2 governance, grants, and finance accounting', () => {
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

  it('tracks config revision history with redaction, detects version conflict, and restores safely (T02)', async () => {
    const snap1 = await configStore.patchConfigBatch(
      { 'global.owner_timezone': 'Asia/Tokyo', 'custom.secret_token': 'super-secret-value' },
      'owner',
    );
    await recordRevisionHistory(pool, {
      objectRef: 'system.config',
      rev: snap1.version,
      diff: { 'global.owner_timezone': 'Asia/Tokyo', 'custom.secret_token': 'super-secret-value' },
      snapshot: snap1.values,
      actorRef: 'owner',
      reason: 'test_change',
    });

    const history = await listConfigHistory(pool, 10);
    expect(history[0]?.snapshot['custom.secret_token']).toBe('[REDACTED]');

    const preview = await previewConfigPatch(configStore, { 'global.owner_timezone': 'UTC' }, snap1.version - 1);
    expect(preview.versionConflict).toBe(true);
    expect(preview.timezoneCutoverNote).toContain('时区变更');

    await configStore.patchConfig('global.owner_timezone', 'Europe/London', 'owner');
    const restored = await restoreConfigRevision(pool, configStore, {
      targetRev: snap1.version,
      actorRef: 'owner',
    });
    expect(restored.restoredFromRev).toBe(snap1.version);
    expect(await configStore.getValue('global.owner_timezone')).toBe('Asia/Tokyo');
  });

  it('syncs town_control epoch on emergency stop/resume and manages policy_grants', async () => {
    const stopped = await writeEmergencyStop(pool, true, 'owner');
    expect(stopped.stopped).toBe(true);
    const state = await getTownControlState(pool, configStore);
    expect(state.control.stop_state).toBe('STOPPED');
    expect(Number(state.control.epoch)).toBe(stopped.epoch);

    const preview = await previewTownResume(pool);
    expect(preview.stopped).toBe(true);

    await writeEmergencyStop(pool, false, 'owner');
    const grant = await createPolicyGrant(pool, {
      principal: 'agent:mayor',
      resource: 'zone.vault',
      actions: ['read', 'probe'],
    });
    expect((await listEffectivePermissions(pool, 'agent:mayor')).some((g) => g.grant_id === grant.grant_id)).toBe(true);

    const revoked = await revokePolicyGrant(pool, grant.grant_id);
    expect(revoked.status).toBe('REVOKED');
    expect((await listEffectivePermissions(pool, 'agent:mayor')).some((g) => g.grant_id === grant.grant_id)).toBe(false);
  });

  it('enforces spend mandates, unknown price block, per-request reserve and idempotent cross-day settlement (F09, T06, T07, T56)', async () => {
    const mandate = await createSpendMandate(pool, {
      channelScope: { endpointId: 'ep-1' },
      purposes: ['WORK'],
      currency: 'USD',
      perCall: '1.00',
      perDay: '2.00',
      mode: 'STANDING',
      validTo: new Date(Date.now() + 86_400_000),
      approvedRef: 'approval-1',
    });

    // Unpriced model blocked under active spend mandate
    await expect(
      reserveModelRequest(pool, {
        modelId: 'unpriced-model',
        endpointId: 'ep-1',
        reservedTokens: 1000,
        mandateId: mandate.mandate_id,
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_MODEL_PRICE' });

    await setModelPrice(pool, {
      modelId: 'priced-model',
      currency: 'USD',
      units: 1_000_000,
      inputPrice: '2.00',
      outputPrice: '10.00',
    });

    // Reserve 200 tokens on yesterday's ledger date -> cost_hold = 200 * 10 / 1e6 = 0.00200000
    const req1 = await reserveModelRequest(pool, {
      modelId: 'priced-model',
      endpointId: 'ep-1',
      zoneId: 'zone.citadel',
      reservedTokens: 200,
      mandateId: mandate.mandate_id,
      ledgerDate: '2026-12-14',
    });
    expect(req1.state).toBe('RESERVED');

    // Duplicate late receipt (T07) on original ledgerDate settles only once and releases difference (200 - 180 = 20)
    const settled1 = await settleModelRequest(pool, req1.request_id, {
      actualTokens: 180,
      usage: { promptTokens: 100, completionTokens: 80 },
      receiptKey: 'r-1',
    });
    const settled2 = await settleModelRequest(pool, req1.request_id, {
      actualTokens: 180,
      usage: { promptTokens: 100, completionTokens: 80 },
      receiptKey: 'r-2-dup',
    });
    expect(settled1.state).toBe('SETTLED');
    expect(settled2.cost).toBe(settled1.cost);

    const entries = await pool.query<{ kind: string; amount: string; ledger_date: Date }>(
      `SELECT kind, amount::text, ledger_date FROM budget_entries WHERE request_id = $1 ORDER BY created_at ASC`,
      [req1.request_id],
    );
    expect(entries.rows.map((r) => `${r.kind}:${r.amount}`)).toEqual(['HOLD:200', 'RELEASE:20', 'DEBIT:180']);

    // Revise & revoke mandate: revoked mandate refuses new paid requests
    const revised = await reviseSpendMandate(pool, mandate.mandate_id, { perDay: '5.00' });
    expect(Number(revised.per_day)).toBe(5);
    await transitionSpendMandate(pool, mandate.mandate_id, 'revoke');
    await expect(
      reserveModelRequest(pool, {
        modelId: 'priced-model',
        endpointId: 'ep-1',
        reservedTokens: 100,
        mandateId: mandate.mandate_id,
      }),
    ).rejects.toMatchObject({ code: 'MANDATE_INACTIVE' });

    const usage = await getMandateUsage(pool, mandate.mandate_id);
    expect(usage.mandate.state).toBe('REVOKED');

    // Statement reconcile skips unknown ids safely
    const req2 = await reserveModelRequest(pool, {
      modelId: 'priced-model',
      endpointId: 'ep-1',
      reservedTokens: 500,
    });
    const rec = await reconcileQuotaStatement(pool, [
      { requestId: req2.request_id, actualTokens: 320, receiptKey: 'stmt-1' },
      { requestId: '00000000-0000-4000-8000-000000000999', actualTokens: 10 },
    ]);
    expect(rec).toEqual({ reconciled: 1, skippedUnknown: 1 });
  });
});
