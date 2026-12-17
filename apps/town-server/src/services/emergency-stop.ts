/**
 * The town-wide stop flag, persisted.
 *
 * Spec §02.3: the stop must survive a restart, block new dispatch, model calls,
 * tool writes, automatic healing and automatic publishing on every path, and be
 * lifted only by the owner's own resume. An in-memory boolean satisfied none of
 * that — a restart silently cleared it.
 *
 * The row lives in `system_configs` under one key so it participates in the same
 * monotonic `config_version` ledger as every other setting, and `epoch` gives every
 * transition a generation number so in-flight work can tell which stop it ran under.
 */
import type { Pool } from 'pg';

export const EMERGENCY_STOP_KEY = 'town.emergency_stop';

export interface EmergencyStopState {
  readonly stopped: boolean;
  /** Increments on every transition; 0 means it has never been toggled. */
  readonly epoch: number;
  readonly by: string | null;
  readonly at: string | null;
}

const STOPPED_DEFAULT: EmergencyStopState = { stopped: false, epoch: 0, by: null, at: null };

/** Reads the persisted state. A missing or malformed row means "not stopped". */
export async function readEmergencyStop(pool: Pool): Promise<EmergencyStopState> {
  const res = await pool.query<{ config_value_json: unknown }>(
    'SELECT config_value_json FROM system_configs WHERE config_key = $1',
    [EMERGENCY_STOP_KEY],
  );
  const raw = res.rows[0]?.config_value_json;
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return STOPPED_DEFAULT;
  }
  const record = raw as Record<string, unknown>;
  return {
    stopped: record['stopped'] === true,
    epoch: Number.isFinite(Number(record['epoch'])) ? Number(record['epoch']) : 0,
    by: typeof record['by'] === 'string' ? record['by'] : null,
    at: typeof record['at'] === 'string' ? record['at'] : null,
  };
}

/**
 * True when the town is stopped. Every dispatch, model, tool, heal and publish path
 * calls this rather than trusting a cached boolean.
 */
export async function isEmergencyStopped(pool: Pool): Promise<boolean> {
  return (await readEmergencyStop(pool)).stopped;
}

/**
 * The tool-write gate: the refusal an agent reads, or null when the call may run.
 *
 * Lives here with the flag so every path words the refusal the same way.
 */
export async function refuseWriteWhileStopped(pool: Pool, toolName: string): Promise<string | null> {
  if (!(await isEmergencyStopped(pool))) return null;
  return `ERROR: the town is stopped; ${toolName} is a write and cannot run`;
}

/**
 * Transitions the flag, bumping the epoch.
 *
 * The read-modify-write runs under an advisory lock so two simultaneous requests
 * cannot both compute the same epoch and lose one transition.
 */
export async function writeEmergencyStop(
  pool: Pool,
  stopped: boolean,
  by: string,
): Promise<EmergencyStopState> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [EMERGENCY_STOP_KEY]);
    const current = await readEmergencyStop(client as unknown as Pool);
    const next: EmergencyStopState = {
      stopped,
      epoch: current.epoch + 1,
      by,
      at: new Date().toISOString(),
    };
    await client.query(
      `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by, updated_at)
       VALUES ($1, $2::jsonb, COALESCE((SELECT MAX(config_version) FROM system_configs), 0) + 1, $3, NOW())
       ON CONFLICT (config_key) DO UPDATE
       SET config_value_json = EXCLUDED.config_value_json,
           config_version = EXCLUDED.config_version,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
      [EMERGENCY_STOP_KEY, JSON.stringify(next), by],
    );
    const reg = await client.query<{ reg: string | null }>(`SELECT to_regclass('town_control')::text AS reg`);
    if (reg.rows[0]?.reg) {
      await client.query(
        `INSERT INTO town_control (town_id, global_rev, epoch, stop_state, stopped_by, stop_at, updated_at)
         VALUES ('default', 1, $1, $2, $3, CASE WHEN $4 THEN NOW() ELSE NULL END, NOW())
         ON CONFLICT (town_id) DO UPDATE SET
           global_rev = town_control.global_rev + 1,
           epoch = EXCLUDED.epoch,
           stop_state = EXCLUDED.stop_state,
           stopped_by = EXCLUDED.stopped_by,
           stop_at = CASE WHEN $4 THEN NOW() ELSE town_control.stop_at END,
           updated_at = NOW()`,
        [next.epoch, stopped ? 'STOPPED' : 'RUNNING', by, stopped],
      );
    }
    await client.query('COMMIT');
    return next;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
