import type { Pool } from 'pg';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { TownWebSocketHub } from '../ws/town-hub.js';

/**
 * Watches `depot_artifacts` and announces each new product once.
 *
 * Why polling rather than a hook in DepotService: the depot is a library shared
 * by the gateway, the foundry and tool-output truncation. A watcher keeps the
 * announce-once rule in one place instead of asking every producer to remember.
 */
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

export class DepotNotifier {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private polling = false;
  /** URIs already announced; bounded because artifacts eventually expire. */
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
        `SELECT artifact_uri, file_name, mime_type, byte_size, producer_zone_id, created_at
           FROM depot_artifacts
          ORDER BY created_at DESC
          LIMIT 50`,
      );

      // Forget URIs that fell out of the window so the set cannot grow forever.
      const inWindow = new Set(res.rows.map((row) => row.artifact_uri));
      for (const uri of this.announced) {
        if (!inWindow.has(uri)) this.announced.delete(uri);
      }

      let sent = 0;
      // Oldest first so the owner reads products in production order.
      for (const row of [...res.rows].reverse()) {
        if (this.announced.has(row.artifact_uri)) continue;
        this.announced.add(row.artifact_uri);

        const fileName = this.deps.scrubber.scrub(row.file_name);
        const size = formatBytes(Number(row.byte_size));

        await this.deps.imNotifier.send({
          title: `驿站新成品 · ${fileName}`,
          body: `${row.producer_zone_id} 产出 ${fileName}（${size}，${row.mime_type}）`,
          // Products are not time-critical; quiet hours may hold them.
          urgent: false,
        });

        // The 3D console and the mobile pixel app both read this frame.
        this.deps.wsHub.publishAlert('DEPOT_ARTIFACT_READY', {
          artifactUri: row.artifact_uri,
          fileName,
          mimeType: row.mime_type,
          byteSize: Number(row.byte_size),
          producerZoneId: row.producer_zone_id,
          previewUrl: `/api/depot/file/${encodeURIComponent(row.artifact_uri)}`,
        });
        sent += 1;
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
