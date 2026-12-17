/**
 * Reverse WebSocket client with bounded exponential backoff.
 *
 * A device credential is sent in the Authorization header, never in the query
 * string, so it does not end up in proxy logs. Inbound frames are dispatched to
 * the two callbacks that exist: acks and command requests.
 */
import WebSocket from 'ws';
import { randomInt } from 'node:crypto';
import {
  isAssistRequest,
  isCmdRequest,
  isNack,
  isPolicyChanged,
  isRevoked,
  isWelcome,
  type AssistRequest,
  type EdgeCmdRequest,
  type EdgeNack,
  type EdgePolicyChanged,
  type EdgeWelcome,
  type UpstreamFrame,
} from './protocol.js';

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
  onWelcome?: (frame: EdgeWelcome) => void;
  onNack?: (frame: EdgeNack) => void;
  onPolicyChanged?: (frame: EdgePolicyChanged) => void;
  onRevoked?: (reason: string) => void;
  onAssistRequest?: (frame: AssistRequest) => void;
}

/**
 * Close codes that mean "this credential will never work".
 *
 * 4001 is a missing credential and 4003 a rejected one. Retrying either is pointless
 * — the fix is re-pairing the device — and retrying fast is what produced 70
 * requests a second against the town server.
 */
const FATAL_AUTH_CODES = new Set([4001, 4003]);

/**
 * How long a connection must survive before its success counts.
 *
 * `open` fires on the HTTP 101, which the server sends BEFORE it validates the
 * credential (the handler runs after the upgrade). Resetting the backoff there meant
 * every rejection restarted it at the base delay — the daemon hammered the server at
 * base-rate forever. A connection that is still up after this long has passed
 * validation, so this is the earliest honest moment to trust it.
 */
const STABLE_CONNECTION_MS = 5_000;

export class EdgeClient {
  private socket: WebSocket | null = null;
  private attempt = 0;
  private closedByUs = false;
  /** Set once the connection has proven itself; cleared on every new socket. */
  private settled = false;
  /** Cleared on close so a stale timer cannot reset a live attempt count. */
  private settleTimer: NodeJS.Timeout | null = null;
  /** The last fatal close, so the caller can stop scheduling rather than loop. */
  private fatalReason: string | null = null;

  constructor(private readonly options: EdgeClientOptions) {}

  connect(): void {
    const wsUrl = this.options.serverUrl.replace(/^http/, 'ws') + '/ws/edge';
    const socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${this.options.credential}` },
      handshakeTimeout: 15_000,
    });
    this.socket = socket;

    socket.on('open', () => {
      /*
       * The 101 says nothing about the credential — the server validates it after
       * the upgrade. Treat the connection as good only once it has lived long
       * enough to have passed that check, or once the server has actually spoken.
       */
      this.settled = false;
      this.settleTimer = setTimeout(() => {
        if (socket.readyState === WebSocket.OPEN) {
          this.settled = true;
          this.attempt = 0;
        }
      }, STABLE_CONNECTION_MS);
      this.settleTimer.unref?.();
      this.options.onOpen();
    });

    socket.on('message', (raw) => {
      // A frame from the server is proof the handshake passed validation.
      if (!this.settled) {
        this.settled = true;
        this.attempt = 0;
        this.clearSettleTimer();
      }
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

      if (isWelcome(parsed)) { this.options.onWelcome?.(parsed); return; }
      if (isNack(parsed)) { this.options.onNack?.(parsed); return; }
      if (isPolicyChanged(parsed)) { this.options.onPolicyChanged?.(parsed); return; }
      if (isRevoked(parsed)) {
        const why = parsed.reason || 'revoked';
        this.fatalReason = `edge revoked (${why}); automatic reconnect disabled`;
        this.options.onRevoked?.(why);
        this.close();
        return;
      }
      if (isAssistRequest(parsed)) { this.options.onAssistRequest?.(parsed); return; }
      if (isCmdRequest(parsed)) {
        this.options.onCommand(parsed);
      }
    });

    socket.on('close', (code, reason) => {
      this.clearSettleTimer();
      if (this.closedByUs) return;
      const text = reason.toString();
      this.options.onClose(code, text);

      /*
       * A rejected credential cannot fix itself by retrying. Retrying it fast is
       * exactly the flood this client used to produce, so stop and say what the
       * operator has to do instead.
       */
      if (FATAL_AUTH_CODES.has(code)) {
        this.fatalReason =
          `edge credential rejected (${String(code)} ${text || 'no reason'}); ` +
          're-pair this device — automatic reconnect disabled';
        console.error('ws fatal: ' + this.fatalReason);
        return;
      }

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
    this.clearSettleTimer();
    this.socket?.close();
    this.socket = null;
  }

  /** True after a fatal auth close: the caller should not expect a recovery. */
  get isFatal(): boolean {
    return this.fatalReason !== null;
  }

  /** Human-readable reason for the last fatal close, if any. */
  get fatalDetail(): string | null {
    return this.fatalReason;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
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
