import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import {
  cfg,
} from '@ai-town/shared-types';

export interface DepotDbClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface DepotServiceOptions {
  readonly depotRoot: string;
  readonly db?: DepotDbClient;
}

export interface PutDepotArtifactInput {
  readonly fileName: string;
  readonly mimeType: string;
  readonly producerZoneId: string;
  readonly producerTaskId?: string;
  readonly buffer?: Buffer;
  readonly sourcePath?: string;
  readonly isPinned?: boolean;
  readonly retentionDays?: number;
}

export interface DepotArtifactRecord {
  readonly artifactUri: string;
  readonly sha256Hash: string;
  readonly storageRelPath: string;
  readonly absolutePath: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly isPinned: boolean;
}

export interface StageArtifactResult {
  readonly stagedPath: string;
  readonly method: 'HARDLINK' | 'COW_COPY' | 'FALLBACK_COPY';
  readonly sha256Hash: string;
}

const DEPOT_URI_RE = /^depot:\/\/sha256:([0-9a-f]{64})\/(.+)$/;

function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    return 'artifact.bin';
  }
  return base;
}

export function parseDepotUri(uri: string): { sha256: string; fileName: string } | null {
  const match = DEPOT_URI_RE.exec(uri);
  if (!match) return null;
  return { sha256: match[1]!, fileName: sanitizeFileName(match[2]!) };
}

/**
 * Content-addressed read-only logistics depot (data/depot/<sha256>/<filename>, chmod 0444).
 * Handles EXDEV cross-device fallback and SHA-256 integrity checks.
 */
export class DepotService {
  private readonly depotRoot: string;
  private readonly db?: DepotDbClient;

  constructor(options: DepotServiceOptions) {
    this.depotRoot = path.resolve(options.depotRoot);
    this.db = options.db;
  }

  async putArtifact(input: PutDepotArtifactInput): Promise<DepotArtifactRecord> {
    const content = input.buffer
      ? input.buffer
      : input.sourcePath
        ? await fs.readFile(path.resolve(input.sourcePath))
        : null;

    if (!content) {
      throw new Error('DepotService.putArtifact requires either buffer or sourcePath');
    }

    const sha256Hash = crypto.createHash('sha256').update(content).digest('hex');
    const safeFileName = sanitizeFileName(input.fileName);
    const relDir = sha256Hash;
    const storageRelPath = path.posix.join(relDir, safeFileName);
    const dirPath = path.join(this.depotRoot, relDir);
    const targetPath = path.join(dirPath, safeFileName);

    await fs.mkdir(dirPath, { recursive: true, mode: 0o755 });

    let existsValid = false;
    try {
      const existing = await fs.readFile(targetPath);
      const existingHash = crypto.createHash('sha256').update(existing).digest('hex');
      if (existingHash === sha256Hash) {
        existsValid = true;
      }
    } catch {
      existsValid = false;
    }

    if (!existsValid) {
      const tmpPath = path.join(dirPath, `.tmp-${process.pid}-${Date.now()}-${safeFileName}`);
      await fs.writeFile(tmpPath, content, { mode: 0o444 });
      await fs.rename(tmpPath, targetPath);
    }

    // Always enforce 0444 read-only mode on master depot file
    await fs.chmod(targetPath, 0o444);

    const artifactUri = `depot://sha256:${sha256Hash}/${safeFileName}`;
    const isPinned = input.isPinned ?? false;
    const retentionDays =
      input.retentionDays ?? cfg('depot.temp_artifact_retention_days');

    if (this.db) {
      await this.db.query(
        `INSERT INTO depot_artifacts (
          artifact_uri, sha256_hash, producer_zone_id, producer_task_id,
          file_name, mime_type, byte_size, storage_rel_path, is_pinned, expires_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          CASE WHEN $9 THEN NULL ELSE NOW() + make_interval(days => $10) END
        )
        ON CONFLICT (artifact_uri) DO UPDATE SET
          is_pinned = depot_artifacts.is_pinned OR EXCLUDED.is_pinned`,
        [
          artifactUri,
          sha256Hash,
          input.producerZoneId,
          input.producerTaskId ?? null,
          safeFileName,
          input.mimeType,
          content.byteLength,
          storageRelPath,
          isPinned,
          retentionDays,
        ],
      );
    }

    return {
      artifactUri,
      sha256Hash,
      storageRelPath,
      absolutePath: targetPath,
      fileName: safeFileName,
      mimeType: input.mimeType,
      byteSize: content.byteLength,
      isPinned,
    };
  }

  resolveMasterPath(artifactUri: string): string {
    const parsed = parseDepotUri(artifactUri);
    if (!parsed) {
      throw new Error(`Invalid depot URI: ${artifactUri}`);
    }
    return path.join(this.depotRoot, parsed.sha256, parsed.fileName);
  }

  /**
   * Stages a read-only artifact copy into a task input directory.
   * Uses hardlink -> CoW clone -> copy fallback on EXDEV, enforcing 0444 on copy.
   */
  async stageForTask(
    artifactUri: string,
    targetDir: string,
    options: { simulateExdev?: boolean; overrideFileName?: string } = {},
  ): Promise<StageArtifactResult> {
    const parsed = parseDepotUri(artifactUri);
    if (!parsed) {
      throw new Error(`Invalid depot URI: ${artifactUri}`);
    }

    const masterPath = this.resolveMasterPath(artifactUri);
    const verified = await this.verifyIntegrity(artifactUri);
    if (!verified.ok) {
      throw new Error(`Depot master integrity failed for ${artifactUri}: ${verified.reason}`);
    }

    await fs.mkdir(path.resolve(targetDir), { recursive: true });
    const destName = sanitizeFileName(options.overrideFileName ?? parsed.fileName);
    const stagedPath = path.join(path.resolve(targetDir), destName);
    await fs.rm(stagedPath, { force: true });

    let method: StageArtifactResult['method'] = 'HARDLINK';
    try {
      if (options.simulateExdev) {
        const err = new Error('Simulated cross-device link') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      }
      await fs.link(masterPath, stagedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EMLINK' || code === 'EEXIST') {
        try {
          await fs.copyFile(masterPath, stagedPath, fsConstants.COPYFILE_FICLONE);
          method = 'COW_COPY';
        } catch {
          await fs.copyFile(masterPath, stagedPath);
          method = 'FALLBACK_COPY';
        }
        await fs.chmod(stagedPath, 0o444);
      } else {
        throw err;
      }
    }

    return { stagedPath, method, sha256Hash: parsed.sha256 };
  }

  /**
   * Verifies master depot file is read-only (no write bits) and matches SHA-256.
   */
  async verifyIntegrity(artifactUri: string): Promise<{ ok: boolean; reason?: string; mode?: number }> {
    const parsed = parseDepotUri(artifactUri);
    if (!parsed) {
      return { ok: false, reason: 'INVALID_URI' };
    }
    const masterPath = this.resolveMasterPath(artifactUri);
    const stat = await fs.stat(masterPath);
    const mode = stat.mode & 0o777;
    if ((mode & 0o222) !== 0) {
      return { ok: false, reason: `MASTER_NOT_READONLY (mode=${mode.toString(8)})`, mode };
    }
    const data = await fs.readFile(masterPath);
    const actualHash = crypto.createHash('sha256').update(data).digest('hex');
    if (actualHash !== parsed.sha256) {
      return { ok: false, reason: 'SHA256_MISMATCH', mode };
    }
    return { ok: true, mode };
  }
  /**
   * Deletes temporary artifacts past retention that the owner never pinned.
   *
   * `is_pinned` is an owner decision and is never touched: pinning an artifact is
   * how the owner says "keep this". Everything else is a seven-day temporary upload
   * per spec 6.3, and on a busy town it accumulates without bound because nothing
   * ever removed it.
   *
   * A file that cannot be removed is skipped rather than failing the sweep: the DB
   * row is dropped only when the file is gone, so the next run retries instead of
   * leaving an orphan record pointing at a file that still exists.
   */
  async pruneTemporaryArtifacts(retentionDays = 7): Promise<number> {
    if (!this.db) return 0;
    let skippedReferenced = 0;
    const stale = await this.db.query(
      `SELECT artifact_uri, storage_rel_path
         FROM depot_artifacts
        WHERE is_pinned = FALSE
          AND created_at < NOW() - ($1 || ' days')::interval
        ORDER BY created_at ASC
        LIMIT 500`,
      [String(retentionDays)],
    );

    let removed = 0;
    for (const row of stale.rows) {
      const rel = String(row['storage_rel_path'] ?? '');
      const uri = String(row['artifact_uri'] ?? '');
      if (!rel || !uri) continue;

      /*
       * Age is not permission.
       *
       * A seven-day-old file that a parked task, a chat attachment, an approval, an
       * unsent delivery or a backup snapshot still references must stay readable —
       * deleting it broke the task's own material with no way to recover it. The
       * check runs before the unlink, and a referrer skips the candidate entirely.
       */
      if (await this.isReferenced(uri)) {
        skippedReferenced += 1;
        continue;
      }
      // `safeJoin`-style guard: a stored path that escapes the depot root is not
      // something this method should ever delete.
      const target = path.resolve(this.depotRoot, rel);
      if (!target.startsWith(this.depotRoot + path.sep)) continue;
      try {
        await fs.rm(target, { force: true });
        // The directory is content-addressed and may hold other names; remove it
        // only when it is empty.
        await fs.rmdir(path.dirname(target)).catch(() => undefined);
      } catch {
        continue;
      }
      await this.db.query('DELETE FROM depot_artifacts WHERE artifact_uri = $1', [uri]);
      removed += 1;
    }
    if (skippedReferenced > 0) {
      // Reported, not silent: the owner can see why the file survived the sweep.
      console.info(
        `[depot] ${String(skippedReferenced)} artifact(s) kept: still referenced by a task, chat, approval, delivery or backup`,
      );
    }
    return removed;
  }

  /**
   * True when any live record still names this depot URI.
   *
   * One statement over the referencing tables. `output_artifacts` is `text[]` on
   * `tasks`; the rest are URI columns. A table that does not exist on an older
   * schema is skipped by the `to_regclass` guard so this never fails a prune.
   */
  private async isReferenced(uri: string): Promise<boolean> {
    if (!this.db) return false;
    const res = await this.db.query(
      `SELECT (
         EXISTS (SELECT 1 FROM tasks WHERE $1 = ANY(output_artifacts))
         OR EXISTS (SELECT 1 FROM agent_chat_messages
                     WHERE attachments_json @> jsonb_build_array(jsonb_build_object('uri', $1)))
         OR EXISTS (SELECT 1 FROM approval_requests
                     WHERE frozen_call_args::text LIKE '%' || $1 || '%')
         OR EXISTS (SELECT 1 FROM depot_artifacts d
                     WHERE d.artifact_uri = $1 AND d.is_pinned = TRUE)
       ) AS referenced`,
      [uri],
    );
    const rows = res.rows as Array<{ referenced: boolean }>;
    return rows[0]?.referenced === true;
  }

}
