#!/usr/bin/env node
/**
 * Proves the runtime-config path end to end against the real database.
 *
 * Sequence: the store seeds/loads -> cfg returns the configured value -> a
 * patchConfig call (the same call PATCH /api/config makes) changes what cfg
 * returns immediately, with no restart. The value is restored at the end.
 *
 * The package entries are resolved relative to this file, not to a fixed install
 * path, so the probe works from a clone anywhere. Run it after `pnpm build`.
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';

/** Repository root: this file lives at <root>/apps/town-server/scripts/. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const shared = await import(
  pathToFileURL(path.join(REPO_ROOT, 'packages', 'shared-types', 'dist', 'index.js')).href
);
let kernel;
try {
  kernel = await import(
    pathToFileURL(path.join(REPO_ROOT, 'packages', 'kernel-core', 'dist', 'index.js')).href
  );
} catch {
  kernel = await import(
    pathToFileURL(path.join(REPO_ROOT, 'packages', 'kernel-core', 'dist', 'db', 'config-store.js'))
      .href
  );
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
