/**
 * Gap 10 — an attachment never became a file, and never reached the model.
 *
 * The browser read a dropped file into base64, put it in `attachments_json`, and that was
 * the end of it: no Depot upload route existed, so `depot://` was never produced for a chat
 * attachment, and the prompt the model received contained only the owner's text. The bubble
 * drew `📦 name` and the model had no idea a file had been attached.
 *
 * This module turns an inbound attachment into a real depot artifact and describes it for
 * the prompt. Two shapes are accepted because two exist: a `depot://sha256:…` reference
 * (already uploaded) and inline base64 (the browser's clipboard and drop path).
 */
import crypto from 'node:crypto';

import type { DepotService } from '@ai-town/zone-gateway';
import { parseImageMeta } from './depot-probe.js';

/** Minimal DB surface for duplicate detection; optional so tests need no database. */
export interface AttachmentPool {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Uploaded attachment, as it appears in the prompt. */
export interface ResolvedAttachment {
  readonly name: string;
  readonly mime: string;
  readonly bytes: number;
  readonly uri: string;
  readonly sha256: string;
  readonly warnings?: readonly string[];
}

/** The subset of an inbound attachment this module understands. */
export interface InboundAttachment {
  readonly name?: unknown;
  readonly mime?: unknown;
  readonly dataBase64?: unknown;
  readonly uri?: unknown;
}

/** 8 MB: a chat attachment is a screenshot or a log, not a dataset. */
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** `depot://sha256:<hex>[/<file>]` — the hash is the segment right after the scheme. */
const DEPOT_URI = /^depot:\/\/sha256:([0-9a-f]{64})(?:\/|$)/i;

/** The content hash from a depot URI, or null when the URI is not one. */
export function sha256FromDepotUri(uri: string): string | null {
  const match = DEPOT_URI.exec(uri);
  return match ? match[1]!.toLowerCase() : null;
}

/**
 * Stores one attachment and returns its reference, or a reason it was refused.
 *
 * A base64 payload is decoded and written through `DepotService.putArtifact`, which is
 * content-addressed and sets `0444` — so the same screenshot pasted twice costs one file
 * and cannot be mutated afterwards. An attachment that already carries a `depot://` URI is
 * passed through without re-uploading, which is what the retry path sends.
 */
export async function storeAttachment(
  depot: DepotService,
  input: InboundAttachment,
  context: { readonly zoneId: string; readonly taskId?: string; readonly pool?: AttachmentPool },
): Promise<{ ok: true; attachment: ResolvedAttachment } | { ok: false; reason: string }> {
  const name = typeof input.name === 'string' && input.name.length > 0 ? input.name : 'attachment';
  const mime =
    typeof input.mime === 'string' && input.mime.length > 0 ? input.mime : 'application/octet-stream';

  const uri = typeof input.uri === 'string' ? input.uri : '';
  if (uri.startsWith('depot://sha256:')) {
    /*
     * The hash is the segment after the scheme, not everything after it.
     *
     * The artifact URI carries the filename too — measured:
     * `depot://sha256:a4bcd7…f3443/g9.png` — so stripping the prefix alone left
     * `a4bcd7…f3443/g9.png` as the "hash" and any lookup by hash failed.
     */
    const existingHash = sha256FromDepotUri(uri) ?? '';
    return {
      ok: true,
      attachment: { name, mime, bytes: 0, uri, sha256: existingHash },
    };
  }

  const raw = typeof input.dataBase64 === 'string' ? input.dataBase64 : '';
  if (raw.length === 0) {
    return { ok: false, reason: `${name}: no content to store` };
  }
  // A data URL prefix is stripped: `FileReader.readAsDataURL` leaves one on.
  const base64 = raw.includes(',') ? (raw.split(',')[1] ?? '') : raw;

  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return { ok: false, reason: `${name}: payload is not base64` };
  }
  if (buffer.byteLength === 0) return { ok: false, reason: `${name}: payload is empty` };
  if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, reason: `${name}: larger than ${String(MAX_ATTACHMENT_BYTES)} bytes` };
  }

  try {
    const artifact = await depot.putArtifact({
      fileName: name,
      mimeType: mime,
      producerZoneId: context.zoneId,
      ...(context.taskId ? { producerTaskId: context.taskId } : {}),
      buffer,
    });
    const sha256 =
      artifact.sha256Hash ?? crypto.createHash('sha256').update(buffer).digest('hex');
    const warnings: string[] = [];
    const image = parseImageMeta(buffer);
    if (
      image &&
      image.width !== undefined &&
      image.height !== undefined &&
      ((image.width <= 2 && image.height <= 2) || buffer.byteLength <= 200)
    ) {
      warnings.push(`疑似占位图（${String(image.width)}×${String(image.height)}，${String(buffer.byteLength)} 字节）`);
    }
    if (context.pool) {
      const dup = await context.pool
        .query(
          'SELECT COUNT(*)::int AS n FROM depot_artifacts WHERE sha256_hash = $1 AND artifact_uri <> $2',
          [sha256, artifact.artifactUri],
        )
        .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
      const count = Number(dup.rows[0]?.['n'] ?? 0);
      if (count > 0) warnings.push(`与另外 ${String(count)} 个已入库文件哈希相同`);
    }
    return {
      ok: true,
      attachment: {
        name,
        mime,
        bytes: buffer.byteLength,
        uri: artifact.artifactUri,
        sha256,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: `${name}: ${err instanceof Error ? err.message.slice(0, 120) : 'upload failed'}`,
    };
  }
}

/**
 * The block that tells the model what was attached.
 *
 * Stated as a fact rather than as a caption: the model has to know these are files the owner
 * gave it, where they live, and that it can read them — a bare `📦 name` in the UI said none
 * of that. Returns an empty string when there is nothing attached, so the prompt is
 * byte-identical to before for an ordinary message.
 */
export function attachmentsPromptBlock(attachments: readonly ResolvedAttachment[]): string {
  if (attachments.length === 0) return '';
  const lines = attachments.map(
    (a) =>
      `- ${a.name}（${a.mime}${a.bytes > 0 ? `, ${String(a.bytes)} 字节` : ''}）` +
      `：${a.uri}` +
      (a.warnings && a.warnings.length > 0 ? `（${a.warnings.join('；')}）` : ''),
  );
  return (
    '\n主人本轮附带了以下文件，已经存入 Depot（内容寻址、只读）：\n' +
    lines.join('\n') +
    '\n你可以按引用读取它们；不要凭空猜测文件内容，也不要声称看见了你没有读到的部分。'
  );
}

/** What the route stores on the message row: references only. */
export interface StoredAttachmentRow {
  readonly name: string;
  readonly mime: string;
  readonly uri: string;
  readonly bytes: number;
  readonly warnings?: readonly string[];
}

/**
 * Stores every inbound attachment and builds the prompt block for them.
 *
 * One call for the route: a partially stored message would be worse than a refused one —
 * the owner would see a file in the bubble that the model cannot open — so a single failure
 * refuses the whole message with the reason.
 */
export async function ingestAttachments(
  depot: DepotService,
  raw: readonly unknown[],
  zoneId: string,
  options: { readonly pool?: AttachmentPool } = {},
): Promise<
  | { ok: true; rows: StoredAttachmentRow[]; promptBlock: string }
  | { ok: false; reason: string }
> {
  const rows: StoredAttachmentRow[] = [];
  const resolved: ResolvedAttachment[] = [];
  for (const item of raw) {
    const stored = await storeAttachment(depot, item as InboundAttachment, {
      zoneId,
      ...(options.pool ? { pool: options.pool } : {}),
    });
    if (!stored.ok) return { ok: false, reason: stored.reason };
    resolved.push(stored.attachment);
    rows.push({
      name: stored.attachment.name,
      mime: stored.attachment.mime,
      uri: stored.attachment.uri,
      bytes: stored.attachment.bytes,
      ...(stored.attachment.warnings ? { warnings: stored.attachment.warnings } : {}),
    });
  }
  return { ok: true, rows, promptBlock: attachmentsPromptBlock(resolved) };
}
