/**
 * Read-only inspection of a Depot artifact, for agents that must verify evidence.
 *
 * Sentinel and Curator both hit the same wall: an attachment arrived as a
 * `depot://sha256:…` reference, but the only slice tool read tool-overflow logs,
 * so they could not even confirm the bytes, hash or image dimensions without
 * asking a human. This module answers that with metadata only — it never returns
 * the file body — and is wired through the universal `read_log_slice` tool so any
 * role that can already read logs can inspect an artifact too.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';

export interface ImageHeaderInfo {
  readonly format: string;
  readonly width?: number;
  readonly height?: number;
  readonly bitDepth?: number;
  readonly colorType?: number;
  readonly iendFound?: boolean;
  readonly trailingBytes?: number;
  readonly complete?: boolean;
  readonly note?: string;
}

const DEPOT_URI_RE = /^depot:\/\/sha256:([0-9a-f]{64})(?:\/(.+))?$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PNG / GIF / JPEG dimensions from file bytes; no image decoder needed. */
export function parseImageMeta(buffer: Buffer): ImageHeaderInfo | null {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    try {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      const bitDepth = buffer.length > 24 ? buffer[24] : undefined;
      const colorType = buffer.length > 25 ? buffer[25] : undefined;
      let offset = 8;
      let iendFound = false;
      let iendEnd = buffer.length;
      let chunks = 0;
      while (offset + 12 <= buffer.length && chunks < 1024) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        const dataStart = offset + 8;
        const chunkEnd = dataStart + length + 4;
        if (chunkEnd > buffer.length) break;
        chunks += 1;
        if (type === 'IEND') {
          iendFound = true;
          iendEnd = chunkEnd;
          break;
        }
        offset = chunkEnd;
      }
      return {
        format: 'PNG',
        width,
        height,
        ...(bitDepth !== undefined ? { bitDepth } : {}),
        ...(colorType !== undefined ? { colorType } : {}),
        iendFound,
        trailingBytes: iendFound ? Math.max(0, buffer.length - iendEnd) : undefined,
        complete: iendFound,
      };
    } catch {
      return { format: 'PNG', note: 'header parse failed' };
    }
  }
  if (buffer.length >= 10 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) {
    return { format: 'GIF', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd7) {
        offset += 2;
        continue;
      }
      if (offset + 3 >= buffer.length) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      // SOF0/SOF1/SOF2/SOF3/SOF5/SOF6/SOF7/SOF9/SOF10/SOF11/SOF13/SOF14/SOF15
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        if (offset + 8 < buffer.length) {
          return {
            format: 'JPEG',
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7),
            bitDepth: buffer[offset + 4],
          };
        }
        break;
      }
      offset += 2 + length;
    }
    return { format: 'JPEG', note: 'dimensions not found' };
  }
  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const fourcc = buffer.toString('ascii', 12, 16);
    if (fourcc === 'VP8X' && buffer.length >= 30) {
      return {
        format: 'WEBP',
        width: 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16)),
        height: 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16)),
      };
    }
    if (fourcc === 'VP8 ' && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return {
        format: 'WEBP',
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      };
    }
    if (fourcc === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return {
        format: 'WEBP',
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    return { format: 'WEBP', note: 'dimensions not found' };
  }
  return null;
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export interface DepotProbeResult {
  readonly found: boolean;
  readonly reason?: string;
  readonly artifactUri?: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly producerZoneId?: string;
  readonly producerTaskId?: string | null;
  readonly status?: string;
  readonly isPinned?: boolean;
  readonly storedBytes?: number;
  readonly actualBytes?: number;
  readonly storedHash?: string;
  readonly actualHash?: string;
  readonly hashMatches?: boolean;
  readonly readable?: boolean;
  readonly readError?: string;
  readonly prefixHex?: string;
  readonly image?: ImageHeaderInfo | null;
  readonly duplicateCount?: number;
  readonly links?: Array<Record<string, unknown>>;
}

/**
 * Inspects one artifact by depot URI, link UUID, or sha256.
 *
 * The body is never returned: callers get size, hashes, magic bytes, image header
 * and duplicate/link counts — enough to prove what a file is and whether it was
 * mutated, without turning the probe into an exfiltration path.
 */
export async function inspectDepotArtifact(
  pool: Pool,
  dataDir: string,
  refInput: string,
): Promise<DepotProbeResult> {
  const ref = refInput.trim();
  if (!ref) return { found: false, reason: 'empty artifact reference' };

  let artifactUri: string | null = null;
  if (UUID_RE.test(ref)) {
    const link = await pool.query<{ artifact_uri: string }>(
      'SELECT artifact_uri FROM artifact_links WHERE link_id = $1 LIMIT 1',
      [ref],
    );
    artifactUri = link.rows[0]?.artifact_uri ?? null;
    if (!artifactUri) return { found: false, reason: `no artifact link ${ref}` };
  } else if (DEPOT_URI_RE.test(ref)) {
    artifactUri = ref;
  } else {
    const maybeHash = ref.startsWith('sha256:') ? ref.slice(7) : ref;
    if (!SHA256_RE.test(maybeHash)) {
      return { found: false, reason: 'expected a depot://sha256: URI, link UUID, or 64-hex sha256' };
    }
    const byHash = await pool.query<{ artifact_uri: string }>(
      'SELECT artifact_uri FROM depot_artifacts WHERE sha256_hash = $1 ORDER BY is_pinned DESC, created_at DESC LIMIT 1',
      [maybeHash.toLowerCase()],
    );
    artifactUri = byHash.rows[0]?.artifact_uri ?? null;
    if (!artifactUri) return { found: false, reason: `no depot artifact with sha256 ${maybeHash}` };
  }

  let rows = await pool.query<Record<string, unknown>>(
    `SELECT artifact_uri, sha256_hash, producer_zone_id, producer_task_id, file_name, mime_type,
            byte_size, storage_rel_path, is_pinned, expires_at, status, created_at
       FROM depot_artifacts WHERE artifact_uri = $1 LIMIT 1`,
    [artifactUri],
  );
  if (rows.rows.length === 0) {
    const uriHash = DEPOT_URI_RE.exec(artifactUri)?.[1];
    if (uriHash) {
      rows = await pool.query<Record<string, unknown>>(
        `SELECT artifact_uri, sha256_hash, producer_zone_id, producer_task_id, file_name, mime_type,
                byte_size, storage_rel_path, is_pinned, expires_at, status, created_at
           FROM depot_artifacts WHERE sha256_hash = $1 ORDER BY is_pinned DESC, created_at DESC LIMIT 1`,
        [uriHash.toLowerCase()],
      );
      if (rows.rows[0]) artifactUri = String(rows.rows[0]['artifact_uri']);
    }
  }
  const row = rows.rows[0];
  if (!row) return { found: false, reason: `artifact ${artifactUri} not found in depot index` };

  const depotRoot = path.resolve(dataDir, 'depot');
  const fullPath = path.resolve(depotRoot, String(row['storage_rel_path'] ?? ''));
  const inside = fullPath === depotRoot || fullPath.startsWith(depotRoot + path.sep);

  let readable = false;
  let readError: string | undefined;
  let actualBytes: number | undefined;
  let actualHash: string | undefined;
  let head = Buffer.alloc(0);
  let image: ImageHeaderInfo | null = null;

  if (!inside) {
    readError = 'storage path escapes depot root';
  } else {
    try {
      const stat = await fs.stat(fullPath);
      readable = true;
      actualBytes = stat.size;
      actualHash = await sha256File(fullPath);
      // Small artifacts are read whole so PNG trailing-byte checks are exact; large
      // ones keep only the header and rely on the streamed hash.
      const fh = await fs.open(fullPath, 'r');
      try {
        const readLen = Math.min(actualBytes, 16 * 1024 * 1024);
        const full = Buffer.alloc(readLen);
        await fh.read(full, 0, readLen, 0);
        head = full.subarray(0, Math.min(4096, full.length));
        image = parseImageMeta(full);
        if (image && actualBytes > readLen) image = { ...image, complete: false, note: 'large file; header only' };
      } finally {
        await fh.close();
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
  }

  const storedHash = String(row['sha256_hash'] ?? '').trim();
  const [dupRes, linksRes] = await Promise.all([
    pool.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM depot_artifacts WHERE sha256_hash = $1 AND artifact_uri <> $2',
      [storedHash, String(row['artifact_uri'])],
    ),
    pool.query<Record<string, unknown>>(
      `SELECT link_id, file_name, owner_ref, pinned, revoked_at, task_id, created_at
         FROM artifact_links WHERE artifact_uri = $1
        ORDER BY created_at DESC LIMIT 10`,
      [String(row['artifact_uri'])],
    ),
  ]);

  return {
    found: true,
    artifactUri: String(row['artifact_uri']),
    fileName: String(row['file_name'] ?? ''),
    mimeType: String(row['mime_type'] ?? ''),
    producerZoneId: String(row['producer_zone_id'] ?? ''),
    producerTaskId: row['producer_task_id'] ? String(row['producer_task_id']) : null,
    status: String(row['status'] ?? ''),
    isPinned: row['is_pinned'] === true,
    storedBytes: Number(row['byte_size'] ?? 0),
    ...(actualBytes !== undefined ? { actualBytes } : {}),
    storedHash,
    ...(actualHash ? { actualHash } : {}),
    ...(actualHash ? { hashMatches: actualHash === storedHash } : {}),
    readable,
    ...(readError ? { readError } : {}),
    prefixHex: head.subarray(0, 8).toString('hex'),
    image,
    duplicateCount: Number(dupRes.rows[0]?.n ?? 0),
    links: linksRes.rows,
  };
}
