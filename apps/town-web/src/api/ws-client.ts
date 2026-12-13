/**
 * The town's WebSocket client: envelope filtering, heartbeat, backoff.
 *
 * Split out of `api/client.ts` to keep that module under the 800-line rail, and
 * because the reconnect loop is the one part of the API surface that has state
 * (timers, backoff, a single-use ticket) rather than being a pure call.
 *
 * Authentication detail: a browser cannot set an Authorization header on a
 * WebSocket handshake, so the credential rides in the URL, where proxies log it.
 * The client therefore asks the server for a 90-second single-use ticket
 * (`POST /api/ws-ticket`) and spends it once per handshake; the long-lived
 * session cookie stays out of the URL entirely.
 */
import type { WsFrameEnvelope } from '../types/town';

export interface TownWsTicketResponse {
  readonly ticket: string;
}

export interface TownWsClientOptions {
  onFrame: (frame: WsFrameEnvelope) => void;
  onStatusChange?: (connected: boolean) => void;
  /** Mints a single-use handshake ticket; omit to authenticate by cookie only. */
  mintTicket?: () => Promise<TownWsTicketResponse>;
}

export class TownWsClient {
  private ws: WebSocket | null = null;
  private closedManually = false;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private backoffMs = 1000;

  /** Set once a connection has survived long enough to trust. */
  private stableTimer: number | null = null;
  /** Last inbound frame time, for half-open detection. */
  private lastInboundAt = 0;
  private wsTicket: string | null = null;
  /** Bumped by every connect(); a mint that resolves late must not open a stale socket. */
  private attempt = 0;
  private readonly opts: TownWsClientOptions;

  constructor(opts: TownWsClientOptions) {
    this.opts = opts;
  }

  setTicket(ticket: string | null): void {
    this.wsTicket = ticket;
  }

  connect(): void {
    this.closedManually = false;
    this.clearTimers();
    const attempt = ++this.attempt;

    if (!this.wsTicket && this.opts.mintTicket) {
      void this.opts
        .mintTicket()
        .then((res) => {
          this.wsTicket = res.ticket;
        })
        .catch(() => undefined)
        .finally(() => {
          // A failed mint is not fatal: the session cookie still authenticates
          // the handshake, so reconnect keeps working without a ticket.
          if (attempt === this.attempt && !this.closedManually) this.openSocket();
        });
      return;
    }
    this.openSocket();
  }

  private openSocket(): void {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams({ client: 'web3d' });
    if (this.wsTicket) {
      qs.set('ticket', this.wsTicket);
      // A ticket buys exactly one handshake; the next reconnect mints a new one.
      this.wsTicket = null;
    }
    const url = `${proto}//${window.location.host}/ws/town?${qs.toString()}`;

    try {
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.onopen = () => {
        /*
         * Backoff resets only after a connection has stayed up.
         *
         * Resetting it on every `open` meant an accept-then-drop cycle (server
         * restart, code 1001) reconnected at ~1 Hz indefinitely. A connection that
         * survives the stable window proves the endpoint works; one that drops
         * immediately keeps the growing delay.
         */
        this.stableTimer = window.setTimeout(() => {
          this.backoffMs = 1000;
        }, 15_000);
        this.opts.onStatusChange?.(true);
        this.lastInboundAt = Date.now();
        this.heartbeatTimer = window.setInterval(() => {
          if (this.ws?.readyState === WebSocket.OPEN) {
            /*
             * A half-open socket stays `OPEN` from the browser's point of view, so
             * sending PING forever looked healthy while no frame arrived. If nothing
             * has come back for two heartbeat windows, drop and reconnect.
             */
            if (Date.now() - this.lastInboundAt > 45_000) {
              this.ws.close();
              return;
            }
            this.ws.send(JSON.stringify({ type: 'PING', ts: new Date().toISOString() }));
          }
        }, 20000);
      };

      socket.onmessage = (event) => {
        this.lastInboundAt = Date.now();
        try {
          const parsed = JSON.parse(String(event.data)) as WsFrameEnvelope;
          if (parsed && typeof parsed.type === 'string' && parsed.channel) {
            this.opts.onFrame(parsed);
          }
        } catch {
          // Ignore malformed WS frame without crashing UI
        }
      };

      socket.onclose = (event: CloseEvent) => {
        this.opts.onStatusChange?.(false);
        if (this.stableTimer !== null) {
          window.clearTimeout(this.stableTimer);
          this.stableTimer = null;
        }
        this.clearHeartbeat();
        /*
         * 4001 is the server's "your credential is not valid" (see the handshake in
         * `town-hub.ts`). Reconnecting on it loops forever with a dead session — measured:
         * a revoked session produced an endless `ERR_CONNECTION_REFUSED` retry cycle.
         * The REST hook already sends the user to the login screen; this just stops the
         * pointless reconnect.
         */
        if (event.code === 4001) {
          this.closedManually = true;
          return;
        }
        if (!this.closedManually) {
          this.scheduleReconnect();
        }
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    this.closedManually = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 15000);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedManually) {
        this.connect();
      }
    }, delay);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}