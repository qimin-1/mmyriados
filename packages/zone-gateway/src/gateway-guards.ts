import fs from 'node:fs/promises';
import path from 'node:path';
import type { AutonomyMode } from '@ai-town/shared-types';
import type { DepotService } from './depot-service.js';

export interface QueryResultLike {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface DbClientLike {
  query(text: string, values?: unknown[]): Promise<QueryResultLike>;
  release?(): void;
}

export interface DbPoolLike {
  query(text: string, values?: unknown[]): Promise<QueryResultLike>;
  connect(): Promise<DbClientLike>;
}

export interface ToolOutputGuardResult {
  readonly truncated: boolean;
  readonly callId: string;
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly content?: string;
  readonly headText?: string;
  readonly tailText?: string;
  readonly depotUri?: string;
}

export interface ReadLogSliceResult {
  readonly callId: string;
  readonly page: number;
  readonly pageSize: number;
  readonly totalMatchedLines: number;
  readonly lines: readonly string[];
}

export interface DeleteBoundaryResult {
  readonly allowed: boolean;
  readonly requiresApproval: boolean;
  readonly riskCategory?: 'DELETE_OP';
  readonly resolvedTargetPath: string;
  readonly allowedTaskWorkspaceDir: string;
  readonly approvalRequestId?: string;
  readonly reason: string;
}

export interface StoredLogEntry {
  readonly depotUri?: string;
  readonly rawText: string;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  if (buf.byteLength <= maxBytes) return buf.toString('utf8');
  return buf.subarray(0, maxBytes).toString('utf8');
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (buf.byteLength <= maxBytes) return buf.toString('utf8');
  return buf.subarray(buf.byteLength - maxBytes).toString('utf8');
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * 256KB tool output guard: <= 262144 bytes returned inline; > 262144 overflows to zone.depot
 * with 16KB head + 16KB tail + totalLines + readLogSlice lookup.
 */
export async function guardToolOutputContent(input: {
  callId: string;
  zoneId: string;
  taskId?: string;
  outputText: string;
  inlineLimitBytes: number;
  depotService?: DepotService;
  logIndex: Map<string, StoredLogEntry>;
}): Promise<ToolOutputGuardResult> {
  const buf = Buffer.from(input.outputText, 'utf8');
  const totalBytes = buf.byteLength;
  const totalLines = countLines(input.outputText);

  if (totalBytes <= input.inlineLimitBytes) {
    return {
      truncated: false,
      callId: input.callId,
      totalBytes,
      totalLines,
      content: input.outputText,
    };
  }

  const headTailBytes = 16 * 1024;
  const headText = sliceUtf8Head(buf, headTailBytes);
  const tailText = sliceUtf8Tail(buf, headTailBytes);

  let depotUri: string | undefined;
  if (input.depotService) {
    const artifact = await input.depotService.putArtifact({
      fileName: `tool-output-${input.callId}.log`,
      mimeType: 'text/plain',
      producerZoneId: input.zoneId,
      producerTaskId: input.taskId,
      buffer: buf,
    });
    depotUri = artifact.artifactUri;
  }

  input.logIndex.set(input.callId, { depotUri, rawText: input.outputText });

  return {
    truncated: true,
    callId: input.callId,
    totalBytes,
    totalLines,
    headText,
    tailText,
    depotUri,
  };
}

export async function readLogSliceContent(input: {
  callId: string;
  keyword?: string;
  page?: number;
  pageSize?: number;
  depotService?: DepotService;
  logIndex: Map<string, StoredLogEntry>;
}): Promise<ReadLogSliceResult> {
  const page = Math.max(1, input.page ?? 1);
  const pageSize = Math.max(1, Math.min(500, input.pageSize ?? 100));

  const entry = input.logIndex.get(input.callId);
  let rawText = entry?.rawText;
  if (rawText === undefined && entry?.depotUri && input.depotService) {
    rawText = await fs.readFile(input.depotService.resolveMasterPath(entry.depotUri), 'utf8');
  }
  if (rawText === undefined) {
    throw new Error(`Log slice not found for callId: ${input.callId}`);
  }

  let lines = rawText.split(/\r?\n/);
  if (input.keyword && input.keyword.length > 0) {
    const kw = input.keyword;
    lines = lines.filter((line) => line.includes(kw));
  }

  const start = (page - 1) * pageSize;
  return {
    callId: input.callId,
    page,
    pageSize,
    totalMatchedLines: lines.length,
    lines: lines.slice(start, start + pageSize),
  };
}

/**
 * Deletion boundary guard (Spec Ch 1.3):
 * - Allows deleting temp files strictly inside data/zones-workspaces/<zone_id>/tasks/<task_id>/
 * - Hard-blocks any external deletion (DELETE_OP -> approval_requests) even in FULL_OPEN_SANDBOX.
 */
export async function checkDeleteBoundary(input: {
  zoneId: string;
  taskId: string;
  targetPath: string;
  workspacesRoot: string;
  autonomyMode: AutonomyMode;
  agentId?: string;
  recordApprovalIfBlocked?: boolean;
  pool?: DbPoolLike;
}): Promise<DeleteBoundaryResult> {
  const allowedTaskWorkspaceDir = path.resolve(
    input.workspacesRoot,
    input.zoneId,
    'tasks',
    input.taskId,
  );
  const resolvedTargetPath = path.resolve(input.targetPath);
  const rel = path.relative(allowedTaskWorkspaceDir, resolvedTargetPath);
  const isInsideTaskDir =
    rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);

  if (isInsideTaskDir) {
    return {
      allowed: true,
      requiresApproval: false,
      resolvedTargetPath,
      allowedTaskWorkspaceDir,
      reason: 'Inside task workspace temporary directory',
    };
  }

  let approvalRequestId: string | undefined;
  if (input.recordApprovalIfBlocked && input.pool) {
    const res = await input.pool.query(
      /*
       * The deadline is computed by the database (F17).
       *
       * kernel-core/zone-gateway must not depend on the server's own helpers, and a
       * client-clock deadline could disagree with the decision guard's `NOW()`. A
       * row created here is decidable for twelve hours and then it is not.
       */
      `INSERT INTO approval_requests (
        task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args,
        status, expires_at
      ) VALUES ($1, $2, $3, 'DELETE_OP', $4, $5::jsonb, 'PENDING', NOW() + INTERVAL '12 hours')
      RETURNING approval_id`,
      [
        input.taskId,
        input.agentId ?? 'unknown-agent',
        input.zoneId,
        `Blocked external delete outside task workspace (${input.autonomyMode}): ${resolvedTargetPath}`,
        JSON.stringify({ targetPath: resolvedTargetPath, autonomyMode: input.autonomyMode }),
      ],
    );
    approvalRequestId = res.rows[0]?.['approval_id']
      ? String(res.rows[0]['approval_id'])
      : undefined;
  }

  return {
    allowed: false,
    requiresApproval: true,
    riskCategory: 'DELETE_OP',
    resolvedTargetPath,
    allowedTaskWorkspaceDir,
    approvalRequestId,
    reason: `External DELETE_OP hard-blocked regardless of ${input.autonomyMode}; requires manual approval_requests confirmation`,
  };
}
