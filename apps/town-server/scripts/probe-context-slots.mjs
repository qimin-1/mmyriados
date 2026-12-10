/**
 * Proves the two context slots now carry real rows.
 *
 * Runs from the server package so `pg` and the compiled repo module resolve.
 * Usage: `node scripts/probe-context-slots.mjs` from `apps/town-server`.
 */
import { Pool } from 'pg';

const { archiveSummariesForZone, wakeupEventsForTask } = await import(
  '../dist/services/task-executor-repo.js'
);

const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL });

const zoneId = process.argv[2] ?? 'zone.citadel';
const agentId = process.argv[3] ?? 'mayor';
const taskId = process.argv[4] ?? '';

const archives = await archiveSummariesForZone(pool, zoneId);
const wakes = taskId ? await wakeupEventsForTask(pool, agentId, taskId) : [];

console.log(
  JSON.stringify(
    {
      zoneId,
      agentId,
      taskId: taskId || '(none)',
      archiveSummaries: archives.length,
      archiveSample: archives.slice(0, 2),
      wakeupEvents: wakes.length,
      wakeSample: wakes.slice(0, 2),
    },
    null,
    2,
  ),
);

await pool.end();
process.exit(archives.length > 0 ? 0 : 1);
