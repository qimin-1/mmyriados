import { recordBackupExportV72 } from './v72-engine-hooks.js';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TransferBundle } from '@ai-town/vault-security';
import type { TownServerContext } from '../context.js';
import { ZoneEnvRebuilder } from './zone-env-rebuilder.js';

const execFileAsync = promisify(execFile);

export interface BackupExportResult {
  readonly ok: true;
  readonly fileName: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly entries: readonly string[];
  readonly excludedPatterns: readonly string[];
  readonly transferVaultIncluded: boolean;
  readonly pgDumpIncluded: boolean;
  readonly bundleBase64: string;
}

/**
 * What happened to the database half of a restore.
 *
 * Reported rather than thrown: the vault and the data tree are already in place
 * by the time Postgres is touched, so a failed `psql` must not report the whole
 * restore as failed — but it must be visible, because a town with a fresh vault
 * and an old database is a confusing half-state.
 */
export type PgRestoreStatus =
  | 'RESTORED'
  | 'SKIPPED_NO_DUMP'
  | 'SKIPPED_NO_CONNECTION'
  | 'FAILED';

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the source-side config lives.
 *
 * Defaults to `./config` beside the process root, which is where the repository
 * keeps it. Overridable so a test or a packaged deployment can point elsewhere
 * without a code change.
 */
function resolveConfigRoot(): string {
  return process.env['TOWN_CONFIG_DIR'] ?? path.resolve('config');
}

/**
 * Replays the `pg_dump` text script captured at export time (spec 8.3 #12).
 *
 * `--single-transaction` because a restore that dies halfway leaves a schema
 * that is neither the old one nor the new one, and every later migration would
 * have to guess. One failing statement rolls the whole replay back.
 */
async function restorePostgres(
  dumpPath: string,
  connectionString: string | undefined,
): Promise<{ status: PgRestoreStatus; detail?: string }> {
  if (!(await pathExists(dumpPath))) {
    return { status: 'SKIPPED_NO_DUMP' };
  }
  if (!connectionString) {
    return { status: 'SKIPPED_NO_CONNECTION' };
  }
  /*
   * A restore replays DDL, so the target must not already have the town schema.
   *
   * Measured: restoring onto the database the export came from died at the first
   * `CREATE FUNCTION` with "already exists". That is the right answer, but the
   * failure said nothing about WHY — a partial restore now stops here, before any
   * statement runs, and says the target must be a fresh database.
   */
  try {
    const probe = await execFileAsync(
      'psql',
      ['--no-psqlrc', '-tAc', "SELECT to_regclass('tasks') IS NOT NULL", connectionString],
      { timeout: 10_000 },
    );
    if (probe.stdout.trim() === 't') {
      return {
        status: 'FAILED',
        detail:
          'the target this connection resolves to already has the town schema (tasks exists); a restore replays DDL and must run against a fresh database or a clean schema',
      };
    }
  } catch (err) {
    // The probe failing means psql cannot reach the target at all — let the replay
    // report that with its own message.
    console.warn(
      '[backup] restore preflight could not probe the target: ' +
        (err instanceof Error ? err.message.slice(0, 200) : 'unknown'),
    );
  }
  try {
    await execFileAsync(
      'psql',
      [
        '--no-psqlrc',
        '--single-transaction',
        '-v',
        'ON_ERROR_STOP=1',
        '-f',
        dumpPath,
        connectionString,
      ],
      { timeout: 180_000 },
    );
    return { status: 'RESTORED' };
  } catch (err) {
    /*
     * psql puts the failing statement and its message on stderr, and execFile's
     * message carries only the exit summary. The dump's own error is what tells an
     * operator which statement broke, so it goes into the detail.
     */
    const asExec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const stderr = typeof asExec.stderr === 'string' ? asExec.stderr.trim() : '';
    const stdout = typeof asExec.stdout === 'string' ? asExec.stdout.trim() : '';
    const message = err instanceof Error ? err.message : String(err);
    const detail = [message, stderr, stdout].filter((part) => part.length > 0).join(' | ');
    return { status: 'FAILED', detail: detail.slice(0, 900) };
  }
}

async function copyDirFiltered(
  srcDir: string,
  destDir: string,
  excludedDirNames: ReadonlySet<string>,
): Promise<void> {
  // Copying a directory onto itself is a no-op at best and EINVAL at worst; a
  // restore replayed into the same tree it was exported from hits this.
  if (path.resolve(srcDir) === path.resolve(destDir)) return;
  try {
    const stat = await fs.stat(srcDir);
    if (!stat.isDirectory()) return;
  } catch {
    return;
  }

  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (excludedDirNames.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiltered(srcPath, destPath, excludedDirNames);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

export async function exportTownBackup(
  ctx: TownServerContext,
  transferPassphrase: string,
  dbConnectionString?: string,
): Promise<BackupExportResult> {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'town-backup-export-'));
  const stageDir = path.join(tmpRoot, 'bundle');
  const archivePath = path.join(tmpRoot, 'ai-town-backup.tar.gz');

  try {
    await fs.mkdir(stageDir, { recursive: true });

    // 1) Re-encrypt vault under one-time transferPassphrase
    const transferBundle: TransferBundle = ctx.vaultCipher.exportTransferBundle(transferPassphrase);
    await fs.writeFile(
      path.join(stageDir, 'vault.transfer.enc'),
      JSON.stringify(transferBundle, null, 2),
      { mode: 0o600 },
    );

    // 2) Optional pg_dump when connection string is provided
    let pgDumpIncluded = false;
    const connStr =
      dbConnectionString ??
      process.env['DATABASE_URL'] ??
      process.env['TEST_DATABASE_URL'];
    if (connStr) {
      try {
        const dumpPath = path.join(stageDir, 'db.sql');
        /*
         * `--schema=public` only: the town lives there, and without it the dump
         * carried every schema in the cluster — including probe schemas other tools
         * left behind, which then failed on replay with "already exists".
         */
        await execFileAsync(
          'pg_dump',
          ['--no-owner', '--no-privileges', '--schema=public', '--file', dumpPath, connStr],
          { timeout: 30_000 },
        );
        /*
         * Extensions are provisioned by the deploy, not by the dump.
         *
         * The dump carried `CREATE EXTENSION pg_trgm`, and a replay as a non-superuser
         * failed with "must be owner of extension pg_trgm", so a restore onto a host
         * that already has the extensions could never succeed. Removing those
         * statements is safe: the target is required to have them (they are listed as
         * deployment prerequisites) and the objects the dump creates are ordinary
         * tables that only need the extension to exist.
         */
        const dumpText = await fs.readFile(dumpPath, 'utf8');
        const withoutExtensions = dumpText
          .split('\n')
          /*
           * Provisioned by the target, not by the dump: the extensions (which need a
           * superuser) and the `public` schema that every database already has. Only
           * the ordered, per-statement lines are filtered — multi-line CREATE EXTENSION
           * bodies keep their statement head, and the dump writes them on one line.
           */
          .filter(
            (line) =>
              !/^\s*CREATE EXTENSION/i.test(line) &&
              !/^\s*COMMENT ON EXTENSION/i.test(line) &&
              !/^\s*CREATE SCHEMA public;/i.test(line) &&
              !/^\s*COMMENT ON SCHEMA public/i.test(line),
          )
          .join('\n');
        if (withoutExtensions !== dumpText) {
          await fs.writeFile(dumpPath, withoutExtensions, 'utf8');
        }
        pgDumpIncluded = true;
      } catch (err) {
        // A move-out bundle without the database is not a backup: restoring it
        // onto a new host gives a fresh vault on top of an empty schema. Report
        // this instead of quietly handing out a half bundle.
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`pg_dump failed, refusing to export a partial bundle: ${detail.slice(0, 300)}`);
      }
    } else {
      ctx.wsHub.publishAlert('TOAST_WARNING', {
        reason: 'backup exported without pg_dump: DATABASE_URL is not set on this host',
      });
    }

    // 3) Copy data/zones, data/depot, data/skills-arsenal excluding runtime/ and zones-workspaces/
    const excluded = new Set<string>(['runtime', 'zones-workspaces', 'node_modules', '.venv']);
    const dataStage = path.join(stageDir, 'data');
    await copyDirFiltered(path.join(ctx.dataDir, 'zones'), path.join(dataStage, 'zones'), excluded);
    await copyDirFiltered(path.join(ctx.dataDir, 'depot'), path.join(dataStage, 'depot'), excluded);
    await copyDirFiltered(
      path.join(ctx.dataDir, 'skills-arsenal'),
      path.join(dataStage, 'skills-arsenal'),
      excluded,
    );

    // 4) The source-side config directory (spec 8.3 #12). It is small, it is not
    //    derivable from the database, and a restore that silently dropped it
    //    would leave the new machine looking like the old one until the first
    //    restart reads a default instead.
    const configRoot = resolveConfigRoot();
    await copyDirFiltered(configRoot, path.join(stageDir, 'config'), excluded);

    // 5) Pack tar.gz
    await execFileAsync(
      'tar',
      [
        '--exclude=*/runtime',
        '--exclude=*/runtime/*',
        '--exclude=zones-workspaces',
        '--exclude=zones-workspaces/*',
        '-czf',
        archivePath,
        '-C',
        stageDir,
        '.',
      ],
      { timeout: 30_000 },
    );

    const listRes = await execFileAsync('tar', ['-tzf', archivePath], { timeout: 10_000 });
    const entries = listRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const archiveBuf = await fs.readFile(archivePath);
    const sha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    await recordBackupExportV72(ctx.pool, ctx.wsHub, archivePath, archiveBuf.byteLength);

    return {
      ok: true,
      fileName: `ai-town-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`,
      byteSize: archiveBuf.byteLength,
      sha256,
      entries,
      excludedPatterns: ['data/zones/*/runtime/**', 'data/zones-workspaces/**'],
      transferVaultIncluded: true,
      pgDumpIncluded,
      bundleBase64: archiveBuf.toString('base64'),
    };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

export async function restoreTownBackup(
  ctx: TownServerContext,
  params: {
    transferPassphrase: string;
    bundleBase64?: string;
    transferBundle?: TransferBundle;
    /** Overrides the database the dump is replayed into; defaults to DATABASE_URL. */
    dbConnectionString?: string;
  },
): Promise<{
  /**
   * True only when every attempted stage succeeded. A failed database restore
   * returns false and leaves the live tree untouched (F02).
   */
  ok: boolean;
  reason?: string;
  detail?: string;
  restoredAliases: number;
  restoredDataDirs: string[];
  zoneEnvRebuild?: 'STARTED' | 'NOT_STARTED';
  pgRestore: PgRestoreStatus;
  pgRestoreDetail?: string;
  configRestored: boolean;
  /** Per-stage result for the console; present on success. */
  stages?: Record<string, string>;
}> {
  if (params.transferBundle && !params.bundleBase64) {
    ctx.vaultCipher.importTransferBundle(
      params.transferBundle,
      params.transferPassphrase,
      ctx.masterKey,
    );
    const aliases = ctx.vaultCipher.listAliases();
    ctx.scrubber.registerSecrets(Object.values(ctx.vaultCipher.readAll()));
    return {
      ok: true,
      restoredAliases: aliases.length,
      restoredDataDirs: [],
      pgRestore: 'SKIPPED_NO_DUMP',
      configRestored: false,
    };
  }

  if (!params.bundleBase64) {
    throw new Error('Either bundleBase64 or transferBundle is required');
  }

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'town-backup-restore-'));
  const archivePath = path.join(tmpRoot, 'restore.tar.gz');
  const extractDir = path.join(tmpRoot, 'extracted');

  try {
    await fs.mkdir(extractDir, { recursive: true });
    await fs.writeFile(archivePath, Buffer.from(params.bundleBase64, 'base64'));
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir], { timeout: 30_000 });

    const vaultTransferPath = path.join(extractDir, 'vault.transfer.enc');
    const rawTransfer = await fs.readFile(vaultTransferPath, 'utf8');
    ctx.vaultCipher.importTransferBundle(rawTransfer, params.transferPassphrase, ctx.masterKey);

    // Spec 8.3 #12: the dump was captured at export time but never replayed, so
    // a restore brought back files and secrets on top of whatever tables the
    // new machine already had. Replay it before touching data directories.
    const connStr =
      params.dbConnectionString ??
      process.env['DATABASE_URL'] ??
      process.env['TEST_DATABASE_URL'];
    const pg = await restorePostgres(path.join(extractDir, 'db.sql'), connStr);
    if (pg.status === 'FAILED') {
      /*
       * Stop here. The database is the authority for every other stage — tasks,
       * artifacts, dossiers, ledger dates — so copying four data directories over a
       * live instance whose database was not restored produces exactly the mixed
       * state the spec forbids. Nothing below this line has touched the live tree
       * yet, which is why the refusal is honest rather than a rollback.
       */
      ctx.wsHub.publishAlert('TOAST_ERROR', {
        reason: `database restore failed: ${pg.detail ?? 'unknown error'}; nothing else was overwritten`.slice(0, 240),
      });
      return {
        ok: false,
        reason: 'DATABASE_RESTORE_FAILED',
        detail: pg.detail ?? 'unknown error',
        /*
         * The vault import already ran (it precedes the replay), so report it. A
         * partial restore shown as total failure is as misleading as the reverse:
         * the operator needs to know their secrets were replaced.
         */
        restoredAliases: ctx.vaultCipher.listAliases().length,
        restoredDataDirs: [],
        zoneEnvRebuild: 'NOT_STARTED',
        pgRestore: pg.status,
        pgRestoreDetail: pg.detail,
        configRestored: false,
        stages: {
          database: 'FAILED: ' + (pg.detail ?? 'unknown error').slice(0, 160),
          vault: `replaced (${String(ctx.vaultCipher.listAliases().length)} aliases) BEFORE the database failed`,
          dataDirs: 'not attempted',
          config: 'not attempted',
          zoneEnv: 'not attempted',
        },
      };
    }

    const restoredDataDirs: string[] = [];
    const excluded = new Set<string>(['runtime', 'zones-workspaces', 'node_modules', '.venv']);
    for (const sub of ['zones', 'depot', 'skills-arsenal']) {
      const srcSub = path.join(extractDir, 'data', sub);
      try {
        const st = await fs.stat(srcSub);
        if (st.isDirectory()) {
          await copyDirFiltered(srcSub, path.join(ctx.dataDir, sub), excluded);
          restoredDataDirs.push(sub);
        }
      } catch {
        // optional subdir not present
      }
    }

    const aliases = ctx.vaultCipher.listAliases();
    ctx.scrubber.registerSecrets(Object.values(ctx.vaultCipher.readAll()));

    // The source-side config directory, restored over the live one. A restore is
    // a takeover, so overwriting is the intent; bundles from older builds carry
    // no `config/`, which is reported as "not restored" instead of failing.
    let configRestored = false;
    if (await pathExists(path.join(extractDir, 'config'))) {
      await copyDirFiltered(path.join(extractDir, 'config'), resolveConfigRoot(), excluded);
      configRestored = true;
    }

    // Spec 8.3 #12: the archive deliberately omits node_modules/.venv, so the
    // restored zones have manifests but no dependencies. Rebuild in the
    // background: a restore must not block for minutes on installs.
    const rebuilder = new ZoneEnvRebuilder({
      zonesRoot: path.join(ctx.dataDir, 'zones'),
      wsHub: ctx.wsHub,
    });
    void rebuilder.rebuildAll().catch((err: unknown) => {
      ctx.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'zone env rebuild failed',
      });
    });

    /*
     * Per-stage status, not one boolean.
     *
     * The console needs to show "database: restored / vault: 12 aliases / zones,
     * depot: restored / config: not in this bundle" so a partial restore is visible
     * as partial. `ok: true` now means every stage that was attempted succeeded.
     */
    return {
      ok: true,
      restoredAliases: aliases.length,
      restoredDataDirs,
      zoneEnvRebuild: 'STARTED',
      pgRestore: pg.status,
      pgRestoreDetail: pg.detail,
      configRestored,
      stages: {
        database: pg.status,
        vault: `restored (${String(aliases.length)} aliases)`,
        dataDirs: restoredDataDirs.length > 0 ? restoredDataDirs.join(', ') : 'none in bundle',
        config: configRestored ? 'restored' : 'not in bundle',
        zoneEnv: 'rebuild started in background',
      },
    };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}
