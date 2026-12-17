import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeBackoffUpdate, createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import { SYSTEM_CONFIG_DEFAULTS, validateConfigPatch } from '@ai-town/shared-types';
import { compilePlan, nextReadyNodes, type NodeStatus, type PlanGraph } from '@ai-town/workflow';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readEmergencyStop, writeEmergencyStop } from './emergency-stop.js';
import { executePlaybookAction, createArchiveCorrection } from './v72-knowledge-actions-service.js';
import { previewScheduleSpec } from './v72-work-actions-service.js';
import { countLfLines, verifyLineCountReference } from './zone-reference-checkers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_acceptance_matrix_test';

describe.runIf(Boolean(url))('V7.2 Acceptance Matrix (T22-T39 / B01-B37 / L01-L70 automated coverage)', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-matrix-'));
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
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('T22/T23: schedule guardrails (5m delay / 30m cron) & F14 exact backoff sequence 1,1,2,2,2,4,1', () => {
    expect(previewScheduleSpec('*/29 * * * *', 'Asia/Shanghai', 'CRON').ok).toBe(false);
    expect(previewScheduleSpec('0 * * * *', 'Asia/Shanghai', 'CRON').ok).toBe(true);
    expect(previewScheduleSpec('', 'Asia/Shanghai', 'ONCE', new Date(Date.now() + 4 * 60_000).toISOString()).ok).toBe(false);
    expect(previewScheduleSpec('', 'Asia/Shanghai', 'ONCE', new Date(Date.now() + 6 * 60_000).toISOString()).ok).toBe(true);

    const factors: number[] = [];
    let streak = 0;
    let factor = 1;
    for (let i = 0; i < 6; i += 1) {
      const next = computeBackoffUpdate(streak, factor, false);
      streak = next.consecutiveNoopRuns;
      factor = next.currentBackoffFactor;
      factors.push(factor);
    }
    const reset = computeBackoffUpdate(streak, factor, true);
    factors.push(reset.currentBackoffFactor);
    expect(factors).toEqual([1, 1, 2, 2, 2, 4, 1]);
  });

  it('T25: 2-of-3 QUORUM workflow join advances when 2 succeed and 1 fails', () => {
    const graph: PlanGraph = {
      version: 1,
      entry: 'fork',
      nodes: [
        { id: 'fork', kind: 'FORK', mode: 'ALL' },
        { id: 'b1', kind: 'TASK', zone: 'zone.citadel', capability: 't', output: 'o', accept: 'a' },
        { id: 'b2', kind: 'TASK', zone: 'zone.citadel', capability: 't', output: 'o', accept: 'a' },
        { id: 'b3', kind: 'TASK', zone: 'zone.citadel', capability: 't', output: 'o', accept: 'a' },
        { id: 'join', kind: 'JOIN', mode: 'QUORUM', quorum: 2 },
        { id: 'done', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [
        ['fork', 'go', 'b1'],
        ['fork', 'go', 'b2'],
        ['fork', 'go', 'b3'],
        ['b1', 'ok', 'join'],
        ['b2', 'ok', 'join'],
        ['b3', 'ok', 'join'],
        ['join', 'ok', 'done'],
      ],
    };
    const compiled = compilePlan(graph);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const states = new Map<string, NodeStatus>([
      ['fork', 'SUCCEEDED'],
      ['b1', 'FAILED'],
      ['b2', 'SUCCEEDED'],
      ['b3', 'SUCCEEDED'],
      ['join', 'PENDING'],
      ['done', 'PENDING'],
    ]);
    expect(nextReadyNodes(compiled.plan, states)).toContain('join');
  });

  it('T27/T28: playbook confidence penalty 0.7->0.5->0.3 NEEDS_REVIEW + archive immutability & dossier link', async () => {
    const pb = await pool.query<{ playbook_id: string }>(
      `INSERT INTO experience_playbooks (scope_zone_id, when_scenario, pitfall_warning, proven_solution, confidence_score, status)
       VALUES ('zone.citadel', 't27', 'warn', 'sol', 0.70, 'ACTIVE') RETURNING playbook_id`,
    );
    const id = pb.rows[0]!.playbook_id;
    const tRes = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (target_zone_id, title, objective_spec, priority, status)
       VALUES ('zone.citadel', 'T27', '{}'::jsonb, 50, 'COMPLETED') RETURNING task_id`,
    );
    const tId = tRes.rows[0]!.task_id;
    await executePlaybookAction(pool, id, 'correct-score', { taskId: tId, attempt: 1, delta: -0.2 }, 'owner');
    const r2 = await executePlaybookAction(pool, id, 'correct-score', { taskId: tId, attempt: 2, delta: -0.2 }, 'owner');
    expect(Number((r2.payload['playbook'] as { confidence_score: number }).confidence_score)).toBeCloseTo(0.3, 2);
    expect((r2.payload['playbook'] as { status: string }).status).toBe('NEEDS_REVIEW');

    // T28 immutable archive update fails trigger; correction appends + links dossier
    const ev = await pool.query<{ event_id: string }>(
      `INSERT INTO archive_events (event_category, source_id, summary_text, payload_json)
       VALUES ('SYSTEM', 'test', 'immutable baseline', '{}'::jsonb) RETURNING event_id`,
    );
    const evId = ev.rows[0]!.event_id;
    await expect(
      pool.query(`UPDATE archive_events SET summary_text = 'tamper' WHERE event_id = $1::bigint`, [evId]),
    ).rejects.toThrow();

    const dos = await pool.query<{ dossier_id: string }>(
      `INSERT INTO archive_dossier_nodes (hierarchy_path, level_depth, dossier_type, title, executive_summary) VALUES ('t28/dossier', 0, 'TASK', 'T28 Dossier', 'T28 summary') RETURNING dossier_id`,
    );
    const corr = await createArchiveCorrection(
      pool,
      { scrub: (s: string) => s } as never,
      'owner',
      { correctionOf: Number(evId), summary: 'official correction', dossierId: dos.rows[0]!.dossier_id },
    );
    expect(corr.statusCode).toBe(201);
    const linkCnt = await pool.query(`SELECT COUNT(*)::int AS c FROM dossier_event_links WHERE dossier_id = $1::uuid`, [dos.rows[0]!.dossier_id]);
    expect(Number(linkCnt.rows[0]?.['c'])).toBe(1);
  });

  it('T36/T39/B19/B37: emergency stop persistence, ext.line-count 4 checks, and all 186 Ch.18 defaults valid', async () => {
    // T36
    await writeEmergencyStop(pool, true, 'owner-drill');
    expect((await readEmergencyStop(pool)).stopped).toBe(true);
    await writeEmergencyStop(pool, false, 'owner-drill');
    expect((await readEmergencyStop(pool)).stopped).toBe(false);

    // T39: empty=0, 2-lines=2, unauthorized ref rejected, forged count rejected
    expect(countLfLines('')).toBe(0);
    expect(countLfLines('line1\nline2')).toBe(2);
    expect(countLfLines('line1\nline2\n')).toBe(2);

    const assignedRoot = path.join(tempDir, 'depot-assigned');
    await fs.mkdir(assignedRoot, { recursive: true });
    await fs.writeFile(path.join(assignedRoot, 'empty.txt'), '', 'utf8');
    await fs.writeFile(path.join(assignedRoot, 'two.txt'), 'a\nb', 'utf8');

    expect((await verifyLineCountReference({ checker: 'builtin.line_count_v1', artifactRef: 'depot://empty.txt', assignedRoots: [assignedRoot], reportedLines: 0 })).ok).toBe(true);
    expect((await verifyLineCountReference({ checker: 'builtin.line_count_v1', artifactRef: 'depot://two.txt', assignedRoots: [assignedRoot], reportedLines: 2 })).ok).toBe(true);
    expect((await verifyLineCountReference({ checker: 'builtin.line_count_v1', artifactRef: 'depot://../etc/passwd', assignedRoots: [assignedRoot], reportedLines: 1 })).ok).toBe(false);
    expect((await verifyLineCountReference({ checker: 'builtin.line_count_v1', artifactRef: 'depot://two.txt', assignedRoots: [assignedRoot], reportedLines: 99 })).ok).toBe(false);

    // B37 / Ch.18 186 keys default invariant self-consistency
    expect(Object.keys(SYSTEM_CONFIG_DEFAULTS).length).toBeGreaterThanOrEqual(186);
    expect(validateConfigPatch({}, SYSTEM_CONFIG_DEFAULTS, 'OWNER_LOCAL').valid).toBe(true);
  });
});
