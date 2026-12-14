/**
 * Intakes and decision items against a real database.
 *
 * Both are state machines with uniqueness constraints, so the tests exercise the SQL:
 * idempotent source keys, guarded transitions, a terminal state that refuses further
 * moves, and the rule that an approval may never outlive its business deadline.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCampaign, transitionCampaign } from './campaign-service.js';
import {
  checkAndOpen,
  closeDecision,
  createDecisionItem,
  expireDecisionItems,
  listDecisionItems,
  snoozeDecision,
  withdrawDecision,
} from './decision-service.js';
import {
  IntakeError,
  createIntake,
  getIntake,
  transitionIntake,
} from './intake-service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'p4_intake_test';

describe.runIf(Boolean(url))('intakes and decision items on a real database', () => {
  let admin!: Pool;
  let pool!: Pool;
  let seq = 0;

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

  async function newCampaign() {
    seq += 1;
    return createCampaign(pool, {
      title: `p4-intake goal ${seq}`,
      userRawGoal: '把放进驿站的表格按编号去重',
      ownerAgentId: 'mayor',
    });
  }

  it('dedupes by source key and walks the input-clarification loop', async () => {
    const first = await createIntake(pool, {
      sourceKey: `chat:${seq}:1`,
      sourceKind: 'OWNER_CHAT',
      rawRequest: '把驿站的表格按编号去重',
    });
    expect(first.created).toBe(true);
    expect(first.intake.status).toBe('RECEIVED');

    const again = await createIntake(pool, {
      sourceKey: `chat:${seq}:1`,
      sourceKind: 'OWNER_CHAT',
      rawRequest: 'duplicate text is ignored',
    });
    expect(again.created).toBe(false);
    expect(again.intake.intake_id).toBe(first.intake.intake_id);

    const clarified = await transitionIntake(pool, first.intake.intake_id, 'clarify', {
      questions: ['前导零算不算同一个编号？', '空编号怎么处理？'],
    });
    expect(clarified.status).toBe('NEEDS_INPUT');
    expect(clarified.requirement_rev).toBe(2);
    expect((clarified.normalized_request['questions'] as string[]).length).toBe(2);

    const answered = await transitionIntake(pool, first.intake.intake_id, 'answer', {
      answers: { leadingZeros: 'preserve', empty: 'skip' },
    });
    expect(answered.status).toBe('RECEIVED');
    expect(answered.normalized_request['questions']).toBeUndefined();
    expect(answered.normalized_request['answers']).toEqual({
      leadingZeros: 'preserve',
      empty: 'skip',
    });
  });

  it('records a capability wait, then binds to a real goal and refuses further moves', async () => {
    const intake = await createIntake(pool, {
      sourceKey: `chat:${seq}:2`,
      sourceKind: 'OWNER_CHAT',
      rawRequest: '需要表格去重能力',
    });
    const waiting = await transitionIntake(pool, intake.intake.intake_id, 'waiting', {
      waitKind: 'CAPABILITY',
      blocker: { capability: 'table.dedupe', buildId: null },
    });
    expect(waiting.status).toBe('WAITING_CAPABILITY');
    expect(waiting.blocker['capability']).toBe('table.dedupe');

    const campaign = await newCampaign();
    await expect(
      transitionIntake(pool, intake.intake.intake_id, 'bind', {}),
    ).rejects.toMatchObject({ code: 'INTAKE_BIND_AMBIGUOUS' });

    const bound = await transitionIntake(pool, intake.intake.intake_id, 'bind', {
      campaignId: campaign.campaign_id,
    });
    expect(bound.status).toBe('BOUND');
    expect(bound.campaign_id).toBe(campaign.campaign_id);
    expect(bound.blocker).toEqual({});

    await expect(
      transitionIntake(pool, intake.intake.intake_id, 'cancel', {}),
    ).rejects.toBeInstanceOf(IntakeError);
  });

  it('recheck supersedes the intake when the bound goal was cancelled', async () => {
    const intake = await createIntake(pool, {
      sourceKey: `chat:${seq}:3`,
      sourceKind: 'OWNER_CHAT',
      rawRequest: '每周给我一份去重差异清单',
    });
    const campaign = await newCampaign();
    await transitionIntake(pool, intake.intake.intake_id, 'bind', {
      campaignId: campaign.campaign_id,
    });
    await transitionCampaign(pool, campaign.campaign_id, 'cancel', { reason: 'owner changed mind' });

    const rechecked = await transitionIntake(pool, intake.intake.intake_id, 'recheck');
    expect(rechecked.status).toBe('SUPERSEDED');
    expect(String(rechecked.blocker['recheck'])).toContain('cancelled');
    // Recheck itself is repeatable and stays terminal.
    const twice = await transitionIntake(pool, intake.intake.intake_id, 'recheck');
    expect(twice.status).toBe('SUPERSEDED');
  });

  it('creates the approval only on check, clamped to the business deadline', async () => {
    seq += 1;
    const decided = await createDecisionItem(pool, {
      sourceKey: `publish:${seq}`,
      purpose: '发布新的表格去重技能',
      proposedAction: {
        agentId: 'mayor',
        zoneId: 'zone.foundry',
        riskCategory: 'PUBLISH',
        actionSummary: 'publish skill table-dedupe v1',
        callArgs: { skill: 'table-dedupe', version: '1.0.0' },
      },
      businessDeadline: new Date(Date.now() + 30 * 60_000),
    });
    expect(decided.created).toBe(true);
    expect(decided.decision.status).toBe('OPEN');

    const dup = await createDecisionItem(pool, {
      sourceKey: `publish:${seq}`,
      purpose: 'same subject from the phone',
    });
    expect(dup.created).toBe(false);

    const opened = await checkAndOpen(pool, decided.decision.decision_id, { ttlMinutes: 12 * 60 });
    if (!opened.ok) throw new Error(`expected an approval, got ${opened.code}`);
    expect(opened.decision.status).toBe('APPROVAL_PENDING');
    const approval = await pool.query<{ expires_at: Date; status: string }>(
      `SELECT expires_at, status FROM approval_requests WHERE approval_id = $1`,
      [opened.approvalId],
    );
    expect(approval.rows[0]!.status).toBe('PENDING');
    // 12h TTL would pass the 30-minute business deadline; the deadline wins.
    expect(approval.rows[0]!.expires_at.getTime()).toBeLessThanOrEqual(
      Date.now() + 30 * 60_000 + 5_000,
    );

    await expect(
      checkAndOpen(pool, decided.decision.decision_id),
    ).rejects.toMatchObject({ code: 'DECISION_ALREADY_PENDING' });
    await expect(
      withdrawDecision(pool, decided.decision.decision_id),
    ).rejects.toMatchObject({ code: 'DECISION_HAS_APPROVAL' });

    const snoozed = await snoozeDecision(pool, decided.decision.decision_id, 30);
    expect(snoozed.next_reminder_at).not.toBeNull();

    await pool.query(`UPDATE approval_requests SET status = 'DENIED' WHERE approval_id = $1`, [
      opened.approvalId,
    ]);
    const closed = await closeDecision(pool, decided.decision.decision_id, 'owner declined');
    expect(closed.status).toBe('CLOSED');
  });

  it('expires an item whose real deadline passed, and refuses to open it', async () => {
    seq += 1;
    const late = await createDecisionItem(pool, {
      sourceKey: `late:${seq}`,
      purpose: 'overnight suggestion with a 1am deadline',
      proposedAction: {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        riskCategory: 'WRITE',
        actionSummary: 'apply config change',
      },
      businessDeadline: new Date(Date.now() - 60_000),
    });
    const expired = await checkAndOpen(pool, late.decision.decision_id);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe('DECISION_EXPIRED');
    const reloaded = await getDecision(late.decision.decision_id);
    expect(reloaded.status).toBe('EXPIRED');

    seq += 1;
    const stale = await createDecisionItem(pool, {
      sourceKey: `stale:${seq}`,
      purpose: 'another expired item',
      businessDeadline: new Date(Date.now() - 120_000),
    });
    expect(stale.decision.status).toBe('OPEN');
    const swept = await expireDecisionItems(pool);
    expect(swept).toBeGreaterThanOrEqual(1);
    const open = await listDecisionItems(pool, { status: 'OPEN' });
    expect(open.length).toBe(0);

    async function getDecision(id: string) {
      const res = await pool.query(
        `SELECT status FROM decision_items WHERE decision_id = $1`,
        [id],
      );
      return res.rows[0] as { status: string };
    }
  });

  it('keeps an unknown intake a 404 and an unknown action a 400', async () => {
    await expect(transitionIntake(pool, '00000000-0000-0000-0000-000000000000', 'cancel')).rejects.toMatchObject(
      { code: 'INTAKE_NOT_FOUND', status: 404 },
    );
    const intake = await createIntake(pool, {
      sourceKey: `chat:${seq}:4`,
      sourceKind: 'API',
      rawRequest: 'x',
    });
    await expect(
      transitionIntake(pool, intake.intake.intake_id, 'explode'),
    ).rejects.toMatchObject({ code: 'INTAKE_ACTION_UNKNOWN', status: 400 });
    const fetched = await getIntake(pool, intake.intake.intake_id);
    expect(fetched?.status).toBe('RECEIVED');
  });
});
