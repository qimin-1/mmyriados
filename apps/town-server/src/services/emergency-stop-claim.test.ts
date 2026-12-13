/**
 * The stop flag has to survive the process, and the queue has to refuse a stale
 * claimant. Both are behaviours a stub cannot show, so this runs real SQL.
 *
 * Measured before the fix: the flag lived in one boolean on the context, so a
 * restart resumed a town the owner had halted; and `markDone` took no generation,
 * so a claimant whose row had already been re-claimed still closed it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { EventQueueScheduler } from '@ai-town/kernel-core';
import { randomUUID } from 'node:crypto';

import {
  EMERGENCY_STOP_KEY,
  isEmergencyStopped,
  readEmergencyStop,
  refuseWriteWhileStopped,
  writeEmergencyStop,
} from './emergency-stop.js';

import fs from 'node:fs';
import path from 'node:path';

/**
 * Reads `TEST_DATABASE_URL` from the repository `.env`.
 *
 * Vitest does not load `.env`, and only a suite that happens to run earlier in the
 * same worker populates it — so reading the file here makes the suite independent of
 * ordering instead of skipping when it is run alone.
 */
function testDatabaseUrl(): string | undefined {
  if (process.env['TEST_DATABASE_URL']) return process.env['TEST_DATABASE_URL'];
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    return undefined;
  }
  return process.env['TEST_DATABASE_URL'];
}

const url = testDatabaseUrl();

describe.runIf(Boolean(url))('the persisted stop flag', () => {
  let pool: import('pg').Pool;

  beforeAll(async () => {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: url });
    if (!(await pool.query(`SELECT to_regclass('system_configs') IS NOT NULL`)).rows[0]) {
      throw new Error('system_configs missing: run migrations first');
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM system_configs WHERE config_key = $1', [EMERGENCY_STOP_KEY]);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM system_configs WHERE config_key = $1', [EMERGENCY_STOP_KEY]);
  });

  it('reads "not stopped" from an absent row', async () => {
    const state = await readEmergencyStop(pool);
    expect(state.stopped).toBe(false);
    expect(state.epoch).toBe(0);
    expect(await isEmergencyStopped(pool)).toBe(false);
  });

  it('survives a new reader: a stop written by one caller is seen by the next', async () => {
    const written = await writeEmergencyStop(pool, true, 'OWNER');
    expect(written.stopped).toBe(true);
    expect(written.epoch).toBe(1);

    // A fresh read is what a restarted process does. It must not come back false.
    expect(await isEmergencyStopped(pool)).toBe(true);
  });

  it('bumps the epoch on every transition, and resume lifts it', async () => {
    await writeEmergencyStop(pool, true, 'OWNER');
    const resumed = await writeEmergencyStop(pool, false, 'OWNER');
    expect(resumed.stopped).toBe(false);
    expect(resumed.epoch).toBe(2);
    expect(await isEmergencyStopped(pool)).toBe(false);
  });

  it('refuses a write while stopped but words it per tool', async () => {
    expect(await refuseWriteWhileStopped(pool, 'depot_write')).toBeNull();

    await writeEmergencyStop(pool, true, 'OWNER');
    const refusal = await refuseWriteWhileStopped(pool, 'depot_write');
    expect(refusal).toContain('stopped');
    expect(refusal).toContain('depot_write');

    // A read is not gated; the caller only asks about writes.
    await writeEmergencyStop(pool, false, 'OWNER');
    expect(await refuseWriteWhileStopped(pool, 'depot_write')).toBeNull();
  });

  it('serialises two simultaneous transitions instead of losing one', async () => {
    // Both read epoch 0 and would both write 1 without the advisory lock.
    const [a, b] = await Promise.all([
      writeEmergencyStop(pool, true, 'OWNER'),
      writeEmergencyStop(pool, false, 'OWNER'),
    ]);
    const epochs = [a.epoch, b.epoch].sort((x, y) => x - y);
    expect(epochs).toEqual([1, 2]);
    // Last writer wins the flag, and the row agrees with it.
    const stored = await readEmergencyStop(pool);
    expect(stored.epoch).toBe(2);
  });
});

describe.runIf(Boolean(url))('claim generations on the event queue', () => {
  let pool: import('pg').Pool;
  const scheduler = new EventQueueScheduler();
  // `correlation_id` is a uuid column, so the marker must be a uuid too.
  const marker = randomUUID();

  beforeAll(async () => {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: url });
  });

  afterAll(async () => {
    await pool.query('DELETE FROM event_queue WHERE correlation_id = $1', [marker]).catch(() => undefined);
    await pool.end();
  });

  it('hands out a generation, and rejects a settlement from a replaced claim', async () => {
    await scheduler.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      correlationId: marker,
      payload: { probe: true },
    });

    const first = await scheduler.claimPendingBatch(pool, 50);
    const claimed = first.find((e) => e.correlationId === marker);
    expect(claimed).toBeDefined();
    const firstGeneration = claimed!.claimGeneration;
    expect(firstGeneration).toBeGreaterThan(0);

    /*
     * Simulate the row being taken over: the staleness sweep re-queues it and a
     * second consumer claims it, so the generation moves on. The first claimant's
     * settlement must then be refused.
     */
    await pool.query(
      `UPDATE event_queue
          SET status = 'PENDING', claimed_at = NULL, claim_owner = NULL
        WHERE correlation_id = $1`,
      [marker],
    );
    const second = await scheduler.claimPendingBatch(pool, 50);
    const reclaimed = second.find((e) => e.correlationId === marker);
    expect(reclaimed).toBeDefined();
    expect(reclaimed!.claimGeneration).toBeGreaterThan(firstGeneration!);

    const staleClose = await scheduler.markDone(pool, claimed!.eventId, firstGeneration);
    expect(staleClose).toBe(false);

    const row = await pool.query<{ status: string }>(
      `SELECT status FROM event_queue WHERE correlation_id = $1`,
      [marker],
    );
    expect(row.rows[0]!.status).toBe('PROCESSING');

    const ownerClose = await scheduler.markDone(pool, reclaimed!.eventId, reclaimed!.claimGeneration);
    expect(ownerClose).toBe(true);
  });

  it('keeps an un-upgraded caller working when no generation is given', async () => {
    const solo = randomUUID();
    await scheduler.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      correlationId: solo,
      payload: { probe: true },
    });
    const batch = await scheduler.claimPendingBatch(pool, 50);
    const claimed = batch.find((e) => e.correlationId === solo);
    expect(claimed).toBeDefined();

    expect(await scheduler.markDone(pool, claimed!.eventId)).toBe(true);
    await pool.query('DELETE FROM event_queue WHERE correlation_id = $1', [solo]);
  });
});
