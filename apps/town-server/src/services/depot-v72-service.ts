/**
 * V7.2 Depot chunked uploads & per-recipient links (D57), Knowledge docs (D60),
 * Curation candidates (D61), Skill versions (D63), and Conversations (D77).
 *
 * Closes F07 (reference-protected cleanup), T14 (independent delivery links),
 * B22 (resumable chunked uploads), B23 (per-recipient share & revoke).
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

export class DepotV72Error extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'DepotV72Error';
  }
}

export interface ArtifactLinkRow {
  readonly link_id: string;
  readonly artifact_uri: string;
  readonly file_name: string;
  readonly owner_ref: string;
  readonly purpose: string;
  readonly task_id: string | null;
  readonly producer_zone_id: string | null;
  readonly pinned: boolean;
  readonly recipient_ref: string | null;
  readonly parent_link_id: string | null;
  readonly revoked_at: Date | null;
  readonly created_at: Date;
}

export interface DepotUploadRow {
  readonly upload_id: string;
  readonly file_name: string;
  readonly mime_type: string;
  readonly purpose: string;
  readonly expected_bytes: string | number;
  readonly part_bytes: number;
  readonly expected_sha256: string | null;
  readonly received_parts: number[];
  readonly state: string;
  readonly artifact_uri: string | null;
  readonly expires_at: Date;
  readonly created_at: Date;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeUploadDir(dataDir: string, uploadId: string): string {
  if (!UUID_RE.test(uploadId)) {
    throw new DepotV72Error('INVALID_UPLOAD_ID', 'invalid uploadId', 400);
  }
  return path.join(path.resolve(dataDir), 'depot', 'uploads', uploadId);
}

export async function createDepotUpload(
  pool: Pool,
  dataDir: string,
  input: {
    readonly fileName: string;
    readonly mimeType?: string;
    readonly purpose?: string;
    readonly expectedBytes: number;
    readonly partBytes?: number;
    readonly expectedSha256?: string | null;
  },
): Promise<DepotUploadRow> {
  const partBytes = Math.min(8 * 1024 * 1024, Math.max(1024, input.partBytes ?? 1024 * 1024));
  const res = await pool.query<DepotUploadRow>(
    `INSERT INTO depot_uploads
       (file_name, mime_type, purpose, expected_bytes, part_bytes, expected_sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      path.basename(input.fileName),
      input.mimeType ?? 'application/octet-stream',
      input.purpose ?? 'ATTACHMENT',
      Math.max(0, Math.round(input.expectedBytes)),
      partBytes,
      input.expectedSha256 ?? null,
    ],
  );
  const row = res.rows[0]!;
  await fs.mkdir(safeUploadDir(dataDir, row.upload_id), { recursive: true });
  return row;
}

export async function putDepotUploadPart(
  pool: Pool,
  dataDir: string,
  uploadId: string,
  partNumber: number,
  bytes: Buffer,
): Promise<DepotUploadRow> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    throw new DepotV72Error('INVALID_PART_NUMBER', 'part number must be 1..10000', 400);
  }
  const curRes = await pool.query<DepotUploadRow>(`SELECT * FROM depot_uploads WHERE upload_id = $1`, [uploadId]);
  const cur = curRes.rows[0];
  if (!cur) throw new DepotV72Error('UPLOAD_NOT_FOUND', 'upload session not found', 404);
  if (cur.state !== 'OPEN') {
    throw new DepotV72Error('UPLOAD_NOT_OPEN', `upload is ${cur.state}`, 409);
  }
  const dir = safeUploadDir(dataDir, uploadId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `part-${String(partNumber).padStart(5, '0')}`), bytes);

  const nextParts = Array.from(new Set([...(cur.received_parts ?? []), partNumber])).sort((a, b) => a - b);
  const upd = await pool.query<DepotUploadRow>(
    `UPDATE depot_uploads SET received_parts = $2::int[] WHERE upload_id = $1 RETURNING *`,
    [uploadId, nextParts],
  );
  return upd.rows[0]!;
}

export async function getDepotUpload(pool: Pool, uploadId: string): Promise<DepotUploadRow | null> {
  const res = await pool.query<DepotUploadRow>(`SELECT * FROM depot_uploads WHERE upload_id = $1`, [uploadId]);
  return res.rows[0] ?? null;
}

export async function completeDepotUpload(
  pool: Pool,
  dataDir: string,
  uploadId: string,
  ownerRef = 'OWNER',
): Promise<{ upload: DepotUploadRow; artifactUri: string; link: ArtifactLinkRow }> {
  const cur = await getDepotUpload(pool, uploadId);
  if (!cur) throw new DepotV72Error('UPLOAD_NOT_FOUND', 'upload session not found', 404);
  if (cur.state === 'COMPLETED' && cur.artifact_uri) {
    const linkRes = await pool.query<ArtifactLinkRow>(
      `SELECT * FROM artifact_links WHERE artifact_uri = $1 ORDER BY created_at ASC LIMIT 1`,
      [cur.artifact_uri],
    );
    return { upload: cur, artifactUri: cur.artifact_uri, link: linkRes.rows[0]! };
  }
  if (cur.state !== 'OPEN') throw new DepotV72Error('UPLOAD_NOT_OPEN', `upload is ${cur.state}`, 409);

  const dir = safeUploadDir(dataDir, uploadId);
  const parts = [...(cur.received_parts ?? [])].sort((a, b) => a - b);
  if (parts.length === 0) throw new DepotV72Error('UPLOAD_EMPTY', 'no parts uploaded yet', 400);
  const buffers: Buffer[] = [];
  for (const partNo of parts) {
    buffers.push(await fs.readFile(path.join(dir, `part-${String(partNo).padStart(5, '0')}`)));
  }
  const merged = Buffer.concat(buffers);
  if (Number(cur.expected_bytes) > 0 && merged.byteLength !== Number(cur.expected_bytes)) {
    throw new DepotV72Error('SIZE_MISMATCH', 'uploaded bytes do not match expectedBytes', 400, {
      expected: Number(cur.expected_bytes),
      actual: merged.byteLength,
    });
  }
  const sha256 = crypto.createHash('sha256').update(merged).digest('hex');
  if (cur.expected_sha256 && cur.expected_sha256.toLowerCase() !== sha256) {
    throw new DepotV72Error('DIGEST_MISMATCH', 'sha256 checksum mismatch', 400);
  }

  const safeName = path.basename(cur.file_name).replace(/[^a-zA-Z0-9._-]/g, '_') || 'upload.bin';
  const relPath = path.join('objects', sha256.slice(0, 2), `${sha256}_${safeName}`);
  const finalAbs = path.join(path.resolve(dataDir), 'depot', relPath);
  await fs.mkdir(path.dirname(finalAbs), { recursive: true });
  await fs.writeFile(finalAbs, merged);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);

  const artifactUri = `depot://sha256:${sha256}/${safeName}`;
  return withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO depot_artifacts
         (artifact_uri, sha256_hash, producer_zone_id, file_name, mime_type, byte_size, storage_rel_path)
       VALUES ($1, $2, 'zone.depot', $3, $4, $5, $6)
       ON CONFLICT (artifact_uri) DO NOTHING`,
      [artifactUri, sha256, safeName, cur.mime_type, merged.byteLength, relPath],
    );
    const linkRes = await client.query<ArtifactLinkRow>(
      `INSERT INTO artifact_links
         (artifact_uri, file_name, owner_ref, purpose, producer_zone_id, source_key)
       VALUES ($1, $2, $3, $4, 'zone.depot', $5)
       RETURNING *`,
      [artifactUri, safeName, ownerRef, cur.purpose, `upload:${uploadId}`],
    );
    const upd = await client.query<DepotUploadRow>(
      `UPDATE depot_uploads SET state = 'COMPLETED', artifact_uri = $2 WHERE upload_id = $1 RETURNING *`,
      [uploadId, artifactUri],
    );
    return { upload: upd.rows[0]!, artifactUri, link: linkRes.rows[0]! };
  });
}

export async function cancelDepotUpload(pool: Pool, dataDir: string, uploadId: string): Promise<DepotUploadRow> {
  const upd = await pool.query<DepotUploadRow>(
    `UPDATE depot_uploads
        SET state = CASE WHEN state = 'OPEN' THEN 'CANCELLED' ELSE state END
      WHERE upload_id = $1 RETURNING *`,
    [uploadId],
  );
  if (!upd.rows[0]) throw new DepotV72Error('UPLOAD_NOT_FOUND', 'upload session not found', 404);
  await fs.rm(safeUploadDir(dataDir, uploadId), { recursive: true, force: true }).catch(() => undefined);
  return upd.rows[0];
}

export async function createArtifactLink(
  pool: Pool,
  input: {
    readonly artifactUri: string;
    readonly fileName: string;
    readonly ownerRef?: string;
    readonly purpose?: string;
    readonly taskId?: string | null;
    readonly recipientRef?: string | null;
    readonly parentLinkId?: string | null;
    readonly sourceKey?: string | null;
  },
): Promise<ArtifactLinkRow> {
  const res = await pool.query<ArtifactLinkRow>(
    `INSERT INTO artifact_links
       (artifact_uri, file_name, owner_ref, purpose, task_id, recipient_ref, parent_link_id, source_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      input.artifactUri,
      input.fileName,
      input.ownerRef ?? 'OWNER',
      input.purpose ?? 'DELIVERY',
      input.taskId ?? null,
      input.recipientRef ?? null,
      input.parentLinkId ?? null,
      input.sourceKey ?? null,
    ],
  );
  return res.rows[0]!;
}

/**
 * Resolve a console-supplied depot reference (link UUID or `depot://...` URI) to a link UUID.
 * With createIfMissing, binds a primary link to the artifact so console actions work on
 * artifacts created before any link existed.
 */
export async function resolveArtifactLinkRef(
  pool: Pool,
  refOrUri: string,
  createIfMissing = true,
): Promise<string | null> {
  if (UUID_RE.test(refOrUri)) return refOrUri;
  const existing = await pool.query<{ link_id: string }>(
    `SELECT link_id FROM artifact_links
      WHERE artifact_uri = $1 AND revoked_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [refOrUri],
  );
  if (existing.rows[0]) return existing.rows[0].link_id;
  if (!createIfMissing) return null;
  const art = await pool.query<{ file_name: string }>(
    `SELECT file_name FROM depot_artifacts WHERE artifact_uri = $1 LIMIT 1`,
    [refOrUri],
  );
  if (!art.rows[0]) return null;
  const ins = await pool.query<{ link_id: string }>(
    `INSERT INTO artifact_links
       (artifact_uri, file_name, owner_ref, purpose, producer_zone_id, source_key)
     VALUES ($1, $2, 'OWNER', 'CONSOLE_BIND', 'zone.depot', $3)
     RETURNING link_id`,
    [refOrUri, art.rows[0].file_name, `console-bind:${refOrUri}`],
  );
  return ins.rows[0]?.link_id ?? null;
}

export async function shareArtifactLink(
  pool: Pool,
  linkId: string,
  recipientRef: string,
): Promise<ArtifactLinkRow> {
  const srcRes = await pool.query<ArtifactLinkRow>(`SELECT * FROM artifact_links WHERE link_id = $1`, [linkId]);
  const src = srcRes.rows[0];
  if (!src) throw new DepotV72Error('LINK_NOT_FOUND', 'artifact link not found', 404);
  if (src.revoked_at) throw new DepotV72Error('LINK_REVOKED', 'cannot share revoked link', 409);
  return createArtifactLink(pool, {
    artifactUri: src.artifact_uri,
    fileName: src.file_name,
    ownerRef: src.owner_ref,
    purpose: 'SHARE',
    taskId: src.task_id,
    recipientRef,
    parentLinkId: src.link_id,
  });
}

export async function revokeArtifactLink(pool: Pool, linkId: string): Promise<ArtifactLinkRow> {
  const upd = await pool.query<ArtifactLinkRow>(
    `UPDATE artifact_links SET revoked_at = COALESCE(revoked_at, NOW()) WHERE link_id = $1 RETURNING *`,
    [linkId],
  );
  if (!upd.rows[0]) throw new DepotV72Error('LINK_NOT_FOUND', 'artifact link not found', 404);
  return upd.rows[0];
}

export async function setArtifactLinkPin(pool: Pool, linkId: string, pinned: boolean): Promise<ArtifactLinkRow> {
  const upd = await pool.query<ArtifactLinkRow>(
    `UPDATE artifact_links SET pinned = $2 WHERE link_id = $1 RETURNING *`,
    [linkId, pinned],
  );
  if (!upd.rows[0]) throw new DepotV72Error('LINK_NOT_FOUND', 'artifact link not found', 404);
  await pool
    .query(
      `UPDATE depot_artifacts SET is_pinned = $2 WHERE artifact_uri = (SELECT artifact_uri FROM artifact_links WHERE link_id = $1)`,
      [linkId, pinned],
    )
    .catch(() => undefined);
  return upd.rows[0];
}

export async function renameArtifactLink(pool: Pool, linkId: string, fileName: string): Promise<ArtifactLinkRow> {
  const upd = await pool.query<ArtifactLinkRow>(
    `UPDATE artifact_links SET file_name = $2 WHERE link_id = $1 RETURNING *`,
    [linkId, path.basename(fileName)],
  );
  if (!upd.rows[0]) throw new DepotV72Error('LINK_NOT_FOUND', 'artifact link not found', 404);
  return upd.rows[0];
}

export async function listArtifactRefs(
  pool: Pool,
  artifactUriOrLinkId: string,
): Promise<{ artifactUri: string; activeLinks: ArtifactLinkRow[]; pinnedCount: number; activeTaskRefs: number }> {
  let artifactUri = artifactUriOrLinkId;
  if (UUID_RE.test(artifactUriOrLinkId)) {
    const lRes = await pool.query<ArtifactLinkRow>(`SELECT * FROM artifact_links WHERE link_id = $1`, [
      artifactUriOrLinkId,
    ]);
    if (!lRes.rows[0]) throw new DepotV72Error('LINK_NOT_FOUND', 'artifact link not found', 404);
    artifactUri = lRes.rows[0].artifact_uri;
  }
  const links = await pool.query<ArtifactLinkRow>(
    `SELECT * FROM artifact_links WHERE artifact_uri = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
    [artifactUri],
  );
  const taskRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM tasks
      WHERE status NOT IN ('COMPLETED', 'FAILED_ESCALATED', 'CANCELLED')
        AND output_artifacts::text LIKE $1`,
    [`%${artifactUri}%`],
  );
  return {
    artifactUri,
    activeLinks: links.rows,
    pinnedCount: links.rows.filter((l) => l.pinned).length,
    activeTaskRefs: Number(taskRes.rows[0]?.cnt ?? 0),
  };
}

export async function previewDepotCleanup(pool: Pool): Promise<{
  deletableUris: string[];
  protectedUris: string[];
}> {
  const res = await pool.query<{ artifact_uri: string; is_pinned: boolean; active_links: string }>(
    `SELECT d.artifact_uri, d.is_pinned,
            COUNT(l.link_id) FILTER (WHERE l.revoked_at IS NULL AND (l.pinned OR l.expires_at IS NULL OR l.expires_at > NOW()))::text AS active_links
       FROM depot_artifacts d
       LEFT JOIN artifact_links l ON l.artifact_uri = d.artifact_uri
      WHERE d.created_at < NOW() - INTERVAL '7 days' OR (d.expires_at IS NOT NULL AND d.expires_at <= NOW())
      GROUP BY d.artifact_uri, d.is_pinned`,
  );
  const deletableUris: string[] = [];
  const protectedUris: string[] = [];
  for (const row of res.rows) {
    if (row.is_pinned || Number(row.active_links) > 0) protectedUris.push(row.artifact_uri);
    else deletableUris.push(row.artifact_uri);
  }
  return { deletableUris, protectedUris };
}
