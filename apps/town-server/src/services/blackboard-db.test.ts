/**
 * Blackboard versions against a real database.
 *
 * The interesting rules are all SQL-shaped: version increments on a row lock, a stale
 * writer gets the current version back without touching the row, and every write leaves
 * a history entry so both sides of a conflict remain readable.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlackboardError,
  blackboardHistory,
  listBlackboard,
  upsertBlackboardEntry,
} from './blackboard-service.js';
import { createCampaign } from './campaign-service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'p4_board_test';

describe.runIf(Boolean(url))('campaign blackboard on a real database', () => {
  let admin!: Pool;
  let pool!: Pool;
  let campaignId = '';

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    await seedMunicipalTown(pool, new SystemConfigStore(pool));
    const goal = await createCampaign(pool, {
      title: 'p4 blackboard goal',
      userRawGoal: '每天汇总设备离线情况',
      ownerAgentId: 'mayor',
    });
    campaignId = goal.campaign_id;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('starts at version 1 and records it in history', async () => {
    const first = await upsertBlackboardEntry(pool, campaignId, 'goal.scope', {
      authorAgentId: 'mayor',
      content: { scope: 'all devices' },
      sourceRef: { kind: 'OWNER_CHAT', ref: 'msg-1' },
      kind: 'FACT',
      visibility: 'CAMPAIGN',
    });
    if (!first.ok) throw new Error('expected a write');
    expect(first.created).toBe(true);
    expect(first.entry.version_num).toBe(1);
    expect(first.entry.source_ref).toEqual({ kind: 'OWNER_CHAT', ref: 'msg-1' });

    const history = await blackboardHistory(pool, campaignId, 'goal.scope');
    expect(history).toHaveLength(1);
    expect(history[0]!['version_num']).toBe(1);
  });

  it('increments on a matching expectedVersion and keeps every version', async () => {
    const second = await upsertBlackboardEntry(pool, campaignId, 'goal.scope', {
      authorAgentId: 'mayor',
      content: { scope: 'servers only' },
      expectedVersion: 1,
      kind: 'OPINION',
    });
    if (!second.ok) throw new Error('expected a write');
    expect(second.entry.version_num).toBe(2);
    expect(second.entry.content_json).toEqual({ scope: 'servers only' });
    expect(second.entry.kind).toBe('OPINION');

    const history = await blackboardHistory(pool, campaignId, 'goal.scope');
    expect(history.map((row) => row['version_num'])).toEqual([2, 1]);
    // The previous value is still readable, which is what a merge needs.
    expect(history[1]!['content_json']).toEqual({ scope: 'all devices' });
  });

  it('answers a stale write with the current entry and changes nothing', async () => {
    const stale = await upsertBlackboardEntry(pool, campaignId, 'goal.scope', {
      authorAgentId: 'sentinel',
      content: { scope: 'secret override' },
      expectedVersion: 1,
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error('unreachable');
    expect(stale.conflict).toBe(true);
    expect(stale.current.version_num).toBe(2);
    expect(stale.current.content_json).toEqual({ scope: 'servers only' });

    const entries = await listBlackboard(pool, campaignId);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.content_json).toEqual({ scope: 'servers only' });
    expect((await blackboardHistory(pool, campaignId, 'goal.scope')).length).toBe(2);
  });

  it('refuses a bad key and an unknown campaign without writing', async () => {
    await expect(
      upsertBlackboardEntry(pool, campaignId, 'bad key with spaces', {
        authorAgentId: 'mayor',
        content: {},
      }),
    ).rejects.toBeInstanceOf(BlackboardError);
    await expect(
      upsertBlackboardEntry(pool, '00000000-0000-0000-0000-000000000000', 'k', {
        authorAgentId: 'mayor',
        content: {},
      }),
    ).rejects.toMatchObject({ code: 'BLACKBOARD_CAMPAIGN_MISSING', status: 404 });
  });
});
