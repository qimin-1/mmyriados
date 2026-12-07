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

async function copyDirFiltered(
  srcDir: string,
  destDir: string,
  excludedDirNames: ReadonlySet<string>,
): Promise<void> {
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
        await execFileAsync(
          'pg_dump',
          ['--no-owner', '--no-privileges', '--file', path.join(stageDir, 'db.sql'), connStr],
          { timeout: 30_000 },
        );
        pgDumpIncluded = true;
      } catch {
        pgDumpIncluded = false;
      }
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

    // 4) Pack tar.gz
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
  },
): Promise<{
  ok: true;
  restoredAliases: number;
  restoredDataDirs: string[];
  zoneEnvRebuild?: 'STARTED';
}> {
  if (params.transferBundle && !params.bundleBase64) {
    ctx.vaultCipher.importTransferBundle(
      params.transferBundle,
      params.transferPassphrase,
      ctx.masterKey,
    );
    const aliases = ctx.vaultCipher.listAliases();
    ctx.scrubber.registerSecrets(Object.values(ctx.vaultCipher.readAll()));
    return { ok: true, restoredAliases: aliases.length, restoredDataDirs: [] };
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

    return {
      ok: true,
      restoredAliases: aliases.length,
      restoredDataDirs,
      zoneEnvRebuild: 'STARTED',
    };
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}
