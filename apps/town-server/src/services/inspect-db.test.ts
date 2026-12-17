/**
 * Read-only inspection endpoints against a real database.
 *
 * These routes exist so the console can open a task and see what was recorded instead
 * of a synthesized story. The suite gives them a real task, a checkpoint and two archive
 * events, then checks the JSON the console would receive — including the honest
 * `hasEvidence: false` and the replay capability note.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import dotenv from 'dotenv';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerInspectRoutes } from '../routes/inspect.routes.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'p4_inspect_test';

describe.runIf(Boolean(url))('task inspection and replay on a real database', () => {
  let admin!: Pool;
  let pool!: Pool;
  let app!: FastifyInstance;
  let taskId = '';
  let emptyTaskId = '';

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    await seedMunicipalTown(pool, new SystemConfigStore(pool));

    const created = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks
         (title, target_zone_id, status, objective_spec, inspection_evidence,
          output_artifacts, reviewer_agent_id, completed_at)
       VALUES ('p4 inspect task', 'zone.citadel', 'COMPLETED', '{}'::jsonb,
               '[{"probe":"ok"}]'::jsonb, ARRAY['artifact-1'], 'mayor', NOW())
       RETURNING task_id`,
    );
    taskId = created.rows[0]!.task_id;

    const empty = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (title, target_zone_id, status, objective_spec, inspection_evidence)
       VALUES ('p4 empty evidence', 'zone.citadel', 'COMPLETED', '{}'::jsonb, '[]'::jsonb)
       RETURNING task_id`,
    );
    emptyTaskId = empty.rows[0]!.task_id;

    await pool.query(
      `INSERT INTO task_checkpoints
         (task_id, step_seq, last_step_idempotency, plan_checklist_json, key_facts_json,
          compacted_summary, pending_async_job_ref)
       VALUES ($1, 3, uuid_generate_v4(), '["step-a"]'::jsonb, '{"k":"v"}'::jsonb,
               'compacted summary', 'job-1')`,
      [taskId],
    );
    await pool.query(
      `INSERT INTO archive_events (event_category, source_id, task_id, summary_text, payload_json, occurred_at)
       VALUES ('P4_TEST', 'src-1', $1, 'first', '{}'::jsonb, NOW() - interval '1 hour'),
              ('P4_TEST', 'src-2', $1, 'second', '{}'::jsonb, NOW())`,
      [taskId],
    );

    app = Fastify();
    registerInspectRoutes(app, { pool } as never);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('returns the task, its checkpoint and archive events in order', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/history` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      task: { title: string; status: string };
      checkpoint: { step_seq: number; compacted_summary: string } | null;
      archiveEvents: Array<{ summary_text: string }>;
    };
    expect(body.task.title).toBe('p4 inspect task');
    expect(body.task.status).toBe('COMPLETED');
    expect(body.checkpoint?.step_seq).toBe(3);
    expect(body.checkpoint?.compacted_summary).toBe('compacted summary');
    expect(body.archiveEvents.map((event) => event.summary_text)).toEqual(['first', 'second']);
  });

  it('reports evidence honestly, including its absence', async () => {
    const withEvidence = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/evidence` });
    const body = withEvidence.json() as {
      hasEvidence: boolean;
      reviewerAgentId: string | null;
      outputArtifacts: string[];
    };
    expect(body.hasEvidence).toBe(true);
    expect(body.reviewerAgentId).toBe('mayor');
    expect(body.outputArtifacts).toEqual(['artifact-1']);

    const without = await app.inject({
      method: 'GET',
      url: `/api/tasks/${emptyTaskId}/evidence`,
    });
    expect((without.json() as { hasEvidence: boolean }).hasEvidence).toBe(false);
  });

  it('answers 404 for an unknown task', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/tasks/00000000-0000-0000-0000-000000000000/history',
    });
    expect(res.statusCode).toBe(404);
  });

  it('replays archive events and exposes world_events/snapshots capability (D75/D76)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/replay/events?category=P4_TEST' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      events: Array<{ event_category: string }>;
      worldEvents: unknown[];
      readOnly: boolean;
      capability: { snapshots: boolean };
    };
    expect(body.events).toHaveLength(2);
    expect(body.events.every((event) => event.event_category === 'P4_TEST')).toBe(true);
    expect(body.readOnly).toBe(true);
    expect(Array.isArray(body.worldEvents)).toBe(true);
    expect(body.capability.snapshots).toBe(true);
  });
});
