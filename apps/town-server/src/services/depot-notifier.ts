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


/**
 * `depot://sha256:<hash>[/<file>]` as the depot route's `<hash>/<file>` path.
 *
 * The route splits the wildcard itself and looks the row up by the hash, so the scheme must be
 * dropped. Falls back to the value unchanged when it is not a depot URI.
 */
function depotFilePath(artifactUri: string, fileName: string): string {
  /*
   * The hash segment is taken as-is rather than validated as 64 hex characters: the route
   * looks the row up by whatever hash the URI carries, and a fixture (or an older artifact)
   * with a short hash still has to produce a servable path instead of leaking the scheme.
   */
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

        const fileName = this.deps.scrubber.scrub(row.file_name);
        const size = formatBytes(Number(row.byte_size));

        const result = await this.deps.imNotifier.send({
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
          /*
           * The depot route resolves its wildcard under `data/depot` and keys the row by the
           * first path segment, so it needs `<hash>/<file>` — not the whole `depot://` URI.
           *
           * Measured in the browser: the console's "成品" card requested
           * `/api/depot/file/depot%3A%2F%2Fsha256%3A…%2Fv1-verify2.png` and got 404 for every
           * artifact, while the same file rendered correctly inside the chat bubble.
           */
          previewUrl: depotFilePath(row.artifact_uri, fileName),
        });
        /*
         * Recorded only when a channel accepted it. A quiet-hours or no-channel send
         * returns delivered: 0, and marking it announced meant the artifact card was
         * never sent at all.
         */
        if (result.delivered > 0) {
          this.announced.add(row.artifact_uri);
          sent += 1;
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
