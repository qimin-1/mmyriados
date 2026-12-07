/**
 * Reverse WebSocket client with bounded exponential backoff.
 *
 * A device credential is sent in the Authorization header, never in the query
 * string, so it does not end up in proxy logs. Inbound frames are dispatched to
 * the two callbacks that exist: acks and command requests.
 */
import WebSocket from 'ws';
import { randomInt } from 'node:crypto';
import { isCmdRequest, type EdgeCmdRequest, type UpstreamFrame } from './protocol.js';

export interface EdgeClientOptions {
  serverUrl: string;
  credential: string;
  label: string;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  onOpen: () => void;
  onAck: (idempotencyId: string, duplicate: boolean) => void;
  onCommand: (request: EdgeCmdRequest) => void;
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { type?: unknown }).type === 'EDGE_ACK'
      ) {
        const ack = parsed as { idempotencyId?: unknown; duplicate?: unknown };
        if (typeof ack.idempotencyId === 'string') {
          this.options.onAck(ack.idempotencyId, ack.duplicate === true);
        }
        return;
      }

      if (isCmdRequest(parsed)) {
        this.options.onCommand(parsed);
      }
    });

    socket.on('close', (code, reason) => {
      if (this.closedByUs) return;
      this.options.onClose(code, reason.toString());
      this.scheduleReconnect();
    });

    socket.on('error', (err) => {
      // Close fires right after; log only the reason so the loop stays readable.
      console.error('ws error: ' + err.message);
    });
  }

  send(frame: UpstreamFrame): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  close(): void {
    this.closedByUs = true;
    this.socket?.close();
    this.socket = null;
  }

  private scheduleReconnect(): void {
    this.attempt += 1;
    const base = this.options.reconnectBaseMs;
    const cap = this.options.reconnectMaxMs;
    const delay = Math.min(cap, base * 2 ** (this.attempt - 1));
    // Jitter keeps a fleet of daemons from reconnecting in lockstep. This is a
    // scheduling hint, not a secret, but randomInt keeps the CSPRNG rule simple.
    const jitter = randomInt(0, Math.max(1, Math.floor(delay * 0.2)));
    setTimeout(() => this.connect(), delay + jitter).unref?.();
  }
}
