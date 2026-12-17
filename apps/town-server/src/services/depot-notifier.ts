/**
 * Watches `depot_artifacts` and announces verified finished products once.
 *
 * Durability & verification guard (F06 / D52 / D88):
 *   * Artifacts produced by a non-completed task (e.g. FAILED_ESCALATED) are excluded so
 *     failed outputs never masquerade as finished products.
 *   * `delivery_outbox` records actual IM delivery across restarts; `announced` is only an
 *     in-process hot cache (also keeping stub-pool unit tests deterministic).
 */
import type { Pool } from 'pg';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { TownWebSocketHub } from '../ws/town-hub.js';
import { ensureBusinessIntent, recordDeliveryAttempt } from './delivery-intent-service.js';

export interface DepotNotifierDeps {
  pool: Pool;
  imNotifier: ImNotifier;
  wsHub: TownWebSocketHub;
  scrubber: { scrub(input: string): string };
  pollIntervalMs?: number;
}

interface DepotArtifactRow {
  artifact_uri: string;
  file_name: string;
  mime_type: string;
  byte_size: string | number;
  producer_zone_id: string;
  created_at: Date;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function depotFilePath(artifactUri: string, fileName: string): string {
  const match = /^depot:\/\/sha256:([^/]+)(?:\/(.*))?$/i.exec(artifactUri);
  if (!match) return artifactUri;
  const hash = match[1]!.trim();
  if (hash.length === 0) return artifactUri;
  const file = match[2] && match[2].length > 0 ? match[2] : fileName;
  return `/api/depot/file/${hash}/${encodeURIComponent(file)}`;
}

export class DepotNotifier {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private polling = false;
  private readonly announced = new Set<string>();

  constructor(private readonly deps: DepotNotifierDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const interval = this.deps.pollIntervalMs ?? 20_000;
    this.timer = setInterval(() => void this.pollOnce(), interval);
    this.timer.unref?.();
    void this.pollOnce();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One scan. Returns how many artifacts were announced. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;

    try {
      const res = await this.deps.pool.query<DepotArtifactRow>(
        `SELECT d.artifact_uri, d.file_name, d.mime_type, d.byte_size, d.producer_zone_id, d.created_at
           FROM depot_artifacts d
           LEFT JOIN tasks t ON d.producer_task_id = t.task_id
          WHERE (d.producer_task_id IS NULL OR t.status = 'COMPLETED')
            AND NOT EXISTS (
              SELECT 1 FROM delivery_outbox o
               WHERE o.message_key = ('depot:' || d.artifact_uri)
                 AND o.state = 'DELIVERED'
            )
          ORDER BY d.created_at DESC
          LIMIT 200`,
      );

      const inWindow = new Set(res.rows.map((row) => row.artifact_uri));
      for (const uri of this.announced) {
        if (!inWindow.has(uri)) this.announced.delete(uri);
      }

      let sent = 0;
      for (const row of [...res.rows].reverse()) {
        if (this.announced.has(row.artifact_uri)) continue;

        const fileName = this.deps.scrubber.scrub(row.file_name);
        const size = formatBytes(Number(row.byte_size));
        const messageKey = `depot:${row.artifact_uri}`;

        const { intent } = await ensureBusinessIntent(this.deps.pool, {
          businessKey: messageKey,
          purposeRef: 'depot.notify',
          objectRef: row.artifact_uri,
          effectKind: 'NOTIFY',
          args: { artifactUri: row.artifact_uri, fileName, producerZoneId: row.producer_zone_id },
          sourceRef: 'depot-notifier',
        }).catch(() => ({ intent: { intent_id: null } }));

        const result = await this.deps.imNotifier.send({
          title: `驿站新成品 · ${fileName}`,
          body: `${row.producer_zone_id} 产出 ${fileName}（${size}，${row.mime_type}）`,
          urgent: false,
        });

        this.deps.wsHub.publishAlert('DEPOT_ARTIFACT_READY', {
          artifactUri: row.artifact_uri,
          fileName,
          mimeType: row.mime_type,
          byteSize: Number(row.byte_size),
          producerZoneId: row.producer_zone_id,
          previewUrl: depotFilePath(row.artifact_uri, fileName),
        });

        if (result.delivered > 0) {
          this.announced.add(row.artifact_uri);
          sent += 1;
          await recordDeliveryAttempt(this.deps.pool, {
            messageKey,
            channelRef: 'im.default',
            payloadRef: row.artifact_uri,
            payloadJson: { fileName, mimeType: row.mime_type, producerZoneId: row.producer_zone_id },
            intentId: intent.intent_id ?? null,
            state: 'DELIVERED',
          }).catch(() => undefined);
        } else {
          await recordDeliveryAttempt(this.deps.pool, {
            messageKey,
            channelRef: 'im.default',
            payloadRef: row.artifact_uri,
            payloadJson: { fileName, mimeType: row.mime_type, producerZoneId: row.producer_zone_id },
            intentId: intent.intent_id ?? null,
            state: result.failed > 0 ? 'FAILED' : 'PENDING',
            error: { reason: result.reason ?? 'NOT_DELIVERED' },
          }).catch(() => undefined);
        }
      }
      return sent;
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'depot notifier failed',
      });
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
