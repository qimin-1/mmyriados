import {
  SYSTEM_CONFIG_DEFAULTS,
  configureRuntimeConfig,
  type SystemConfigKey,
} from '@ai-town/shared-types';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from './pool.js';

const CONFIG_PATCH_LOCK_KEY = 88010002;

export interface SystemConfigSnapshot {
  readonly version: number;
  readonly values: Readonly<Record<string, unknown>>;
}

interface SystemConfigRow {
  config_key: string;
  config_value_json: unknown;
  config_version: string | number;
}

/**
 * Runtime configuration store backed by PostgreSQL `system_configs`.
 * Caches an immutable `{ version, values }` snapshot and refreshes atomically.
 */
export class SystemConfigStore {
  private snapshot: SystemConfigSnapshot | null = null;

  constructor(private readonly pool: Pool) {}

  /**
   * Return the cached immutable snapshot synchronously if already loaded, or `null`.
   */
  getCachedSnapshot(): SystemConfigSnapshot | null {
    return this.snapshot;
  }

  /**
   * Seed any missing `SYSTEM_CONFIG_DEFAULTS` keys into `system_configs` and load the snapshot.
   */
  async init(updatedBy = 'SYSTEM'): Promise<SystemConfigSnapshot> {
    await withTransaction(this.pool, async (client) => {
      await this.seedMissingDefaults(client, updatedBy);
    });
    return this.reloadSnapshot();
  }

  /**
   * Return the current immutable snapshot, seeding defaults on first call and refreshing
   * atomically whenever PostgreSQL reports a newer `config_version`.
   */
  async getSnapshot(): Promise<SystemConfigSnapshot> {
    if (this.snapshot === null) {
      return this.init();
    }

    const versionRes = await this.pool.query<{ max_version: string | number }>(
      'SELECT COALESCE(MAX(config_version), 0) AS max_version FROM system_configs',
    );
    const dbVersion = Number(versionRes.rows[0]?.max_version ?? 0);
    if (dbVersion !== this.snapshot.version) {
      return this.reloadSnapshot();
    }
    return this.snapshot;
  }

  /**
   * Convenience helper to read a single typed config key from the latest snapshot.
   */
  async getValue<K extends SystemConfigKey>(key: K): Promise<(typeof SYSTEM_CONFIG_DEFAULTS)[K]> {
    const snap = await this.getSnapshot();
    return snap.values[key] as (typeof SYSTEM_CONFIG_DEFAULTS)[K];
  }

  /**
   * Atomically update or insert a configuration key, incrementing `config_version`
   * monotonically and refreshing the immutable snapshot.
   */
  /** Listeners told about each successful write; see `onPatched`. */
  private readonly changeListeners = new Set<(key: string) => void>();

  /**
   * Applies several keys as ONE revision.
   *
   * The route looped `patchConfig`, one transaction per key, so a batch with two keys
   * could commit the first and fail the second. Here every key is written under the
   * same advisory lock and the same `config_version`, which is what "one revision
   * describes this change" means.
   */
  async patchConfigBatch(
    updates: Record<string, unknown>,
    updatedBy = 'OWNER',
  ): Promise<SystemConfigSnapshot> {
    const entries = Object.entries(updates);
    if (entries.length === 0) return this.getSnapshot();

    const nextSnapshot = await withTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [CONFIG_PATCH_LOCK_KEY]);
      await this.seedMissingDefaults(client, 'SYSTEM');
      const verRes = await client.query<{ next_ver: string | number }>(
        'SELECT COALESCE(MAX(config_version), 0) + 1 AS next_ver FROM system_configs',
      );
      const nextVersion = Number(verRes.rows[0]?.next_ver ?? 1);

      for (const [key, value] of entries) {
        if (!key || key.trim().length === 0) {
          throw new Error('Config key must be a non-empty string');
        }
        await client.query(
          `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by, updated_at)
           VALUES ($1, $2::jsonb, $3, $4, NOW())
           ON CONFLICT (config_key) DO UPDATE
           SET config_value_json = EXCLUDED.config_value_json,
               config_version = EXCLUDED.config_version,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()`,
          [key, JSON.stringify(value ?? null), nextVersion, updatedBy],
        );
      }
      return this.loadFromClient(client);
    });

    this.snapshot = nextSnapshot;
    for (const listener of this.changeListeners) listener('*');
    return nextSnapshot;
  }

  async patchConfig(
    key: string,
    value: unknown,
    updatedBy = 'OWNER',
  ): Promise<SystemConfigSnapshot> {
    if (!key || key.trim().length === 0) {
      throw new Error('Config key must be a non-empty string');
    }

    const nextSnapshot = await withTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [CONFIG_PATCH_LOCK_KEY]);
      await this.seedMissingDefaults(client, 'SYSTEM');

      const verRes = await client.query<{ next_ver: string | number }>(
        'SELECT COALESCE(MAX(config_version), 0) + 1 AS next_ver FROM system_configs',
      );
      const nextVersion = Number(verRes.rows[0]?.next_ver ?? 1);

      await client.query(
        `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3, $4, NOW())
         ON CONFLICT (config_key) DO UPDATE
         SET config_value_json = EXCLUDED.config_value_json,
             config_version = EXCLUDED.config_version,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
        [key, JSON.stringify(value ?? null), nextVersion, updatedBy],
      );

      return this.loadFromClient(client);
    });

    this.snapshot = nextSnapshot;
    /*
     * Tell the listeners which key moved.
     *
     * Some values own derived state: the life pulses are schedules built from
     * `pulse.daily_baseline_times` and `global.owner_timezone`, and re-writing the config
     * without re-seeding left the old schedules running until a restart. The listener
     * decides whether a key matters to it; this only reports.
     */
    for (const listener of this.changeListeners) {
      try {
        listener(key);
      } catch {
        // A listener that throws must not fail the write it was told about.
      }
    }
    return nextSnapshot;
  }

  /**
   * Subscribes to config writes, receiving the key that changed.
   *
   * Returns an unsubscribe function, so a caller that shuts down does not leave a
   * listener pointing at a closed pool.
   */
  onPatched(listener: (key: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private async reloadSnapshot(): Promise<SystemConfigSnapshot> {
    const nextSnapshot = await this.loadFromClient(this.pool);
    this.snapshot = nextSnapshot;
    return nextSnapshot;
  }

  private async seedMissingDefaults(client: PoolClient, updatedBy: string): Promise<void> {
    for (const [key, defaultValue] of Object.entries(SYSTEM_CONFIG_DEFAULTS)) {
      await client.query(
        `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by)
         VALUES ($1, $2::jsonb, 1, $3)
         ON CONFLICT (config_key) DO NOTHING`,
        [key, JSON.stringify(defaultValue), updatedBy],
      );
    }
  }

  private async loadFromClient(queryable: Pool | PoolClient): Promise<SystemConfigSnapshot> {
    const res = await queryable.query<SystemConfigRow>(
      'SELECT config_key, config_value_json, config_version FROM system_configs ORDER BY config_key ASC',
    );

    const values: Record<string, unknown> = { ...SYSTEM_CONFIG_DEFAULTS };
    let maxVersion = res.rows.length > 0 ? 1 : 0;

    for (const row of res.rows) {
      values[row.config_key] = row.config_value_json;
      const rowVer = Number(row.config_version);
      if (rowVer > maxVersion) {
        maxVersion = rowVer;
      }
    }

    // Every service reads through `cfg()`, so the snapshot has to be published
    // here — this is the only place a snapshot is produced.
    configureRuntimeConfig(values);

    return Object.freeze({
      version: maxVersion,
      values: Object.freeze(values),
    });
  }
}
