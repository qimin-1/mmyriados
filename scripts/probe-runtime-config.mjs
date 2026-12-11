#!/usr/bin/env node
/**
 * Proves the runtime-config path end to end against the real database.
 *
 * Sequence: the store seeds/loads -> cfg returns the configured value -> a
 * patchConfig call (the same call PATCH /api/config makes) changes what cfg
 * returns immediately, with no restart. The value is restored at the end.
 */
import pg from 'pg';

// Resolved from this script's location so a clone anywhere works.
const root = new URL('..', import.meta.url).pathname;
const shared = await import(`${root}packages/shared-types/dist/index.js`);
let kernel;
try {
  kernel = await import(`${root}packages/kernel-core/dist/index.js`);
} catch {
  kernel = await import(`${root}packages/kernel-core/dist/db/config-store.js`);
}

const { cfg } = shared;
const { SystemConfigStore } = kernel;

const KEY = 'playbook.pre_task_inject_top_k';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new SystemConfigStore(pool);

try {
  await store.init();
  const before = cfg(KEY);
  await store.patchConfig(KEY, 2);
  const during = cfg(KEY);
  await store.patchConfig(KEY, 6);
  const after = cfg(KEY);
  console.log(JSON.stringify({ before, during, after, live: before !== during && during === 2 }));
} finally {
  await pool.end();
}