/**
 * Reverse WebSocket client with bounded exponential backoff.
 *
 * A device credential is sent in the Authorization header, never in the query
 * string, so it does not end up in proxy logs.
 */
import WebSocket from 'ws';
import type { UpstreamFrame } from './protocol.js';

export interface EdgeClientOptions {
  serverUrl: string;
  credential: string;
  label: string;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  onOpen: () => void;
  onAck: (idempotencyId: string) => void;
  onClose: (code: number, reason: string) => void;
}

export class EdgeClient {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private closedByUs = false;

  constructor(private readonly options: EdgeClientOptions) {}

  connect(): void {
    const wsUrl = this.options.serverUrl.replace(/^http/, 'ws') + '/ws/edge';
    const socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${this.options.credential}` },
      handshakeTimeout: 15_000,
    });
    this.socket = socket;

    socket.on('open', () => {
      this.attempt = 0;
      this.options.onOpen();
    });

    socket.on('message', (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          (parsed as { type?: unknown }).type === 'EDGE_ACK' &&
          typeof (parsed as { idempotencyId?: unknown }).idempotencyId === 'string'
        ) {
          this.options.onAck((parsed as { idempotencyId: string }).idempotencyId);
        }
      } catch {
        // Ignore malformed downlink frames; the connection stays usable.
      }
    });

    socket.on('close', (code, reasonBuf) => {
      this.socket = null;
      this.options.onClose(code, reasonBuf.toString());
      if (!this.closedByUs) this.scheduleReconnect();
    });

    socket.on('error', () => {
      // 'close' always follows; reconnect is handled there to avoid double timers.
    });
  }

  send(frame: UpstreamFrame): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  close(): void {
    this.closedByUs = true;
    this.socket?.close(1000, 'daemon shutting down');
    this.socket = null;
  }

  private scheduleReconnect(): void {
    // Exponential backoff with a hard ceiling: a broken server must not cause a
    // tight reconnect loop.
    const delay = Math.min(
      this.options.reconnectMaxMs,
      this.options.reconnectBaseMs * 2 ** this.attempt,
    );
    this.attempt += 1;
    setTimeout(() => this.connect(), delay);
  }
}
