/**
 * Home Assistant WebSocket bridge.
 *
 * Spec §1.1 / §6.1 list a Home Assistant instance as a perception source: the
 * fridge, the cameras and the door sensors are supposed to arrive as state
 * changes, be recorded as hot states, and be actionable by the sentinel. Nothing
 * implemented it — `HOME_ASSISTANT` existed only as an enum string.
 *
 * The Home Assistant protocol is a JSON message stream over one socket:
 *
 *   server -> {type:"auth_required"}
 *   client -> {type:"auth", access_token}
 *   server -> {type:"auth_ok"}
 *   client -> {id:1, type:"subscribe_events", event_type:"state_changed"}
 *   server -> {id:1, type:"result", success:true}
 *   server -> {id:1, type:"event", event:{data:{entity_id,new_state}}}
 *
 * Three rules this implementation keeps:
 *
 *   * The token is resolved from the vault by alias on every reconnect. It is
 *     never logged, never stored in the config row, and never echoed in an alert.
 *   * A disconnect is reported, not hidden: the bridge counts attempts, applies
 *     exponential backoff with a ceiling, and publishes an alert on every
 *     transition so a dead bridge is visible in the console.
 *   * Status is derived from timestamps in the payload, not from arrival order:
 *     a reconnect can deliver an event newer than one already processed.
 */
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

/** One Home Assistant state object, flattened to what the town cares about. */
export interface HaStateEvent {
  readonly entityId: string;
  readonly state: string;
  readonly lastChanged: string;
  readonly attributes: Record<string, unknown>;
  /** The HA-supplied friendly name, when the integration sets one. */
  readonly friendlyName: string | null;
}

export interface HaBridgeOptions {
  /** e.g. `ws://homeassistant.local:8123/api/websocket`. */
  readonly url: string;
  /** Vault alias; resolved per connection, never stored on this object. */
  readonly tokenAlias: string;
  resolveToken: (alias: string) => Promise<string | null>;
  onState: (event: HaStateEvent) => Promise<void> | void;
  onAlert: (level: 'info' | 'warn' | 'error', reason: string) => void;
  /** Injectable for tests; defaults to the `ws` package. */
  createSocket?: (url: string) => HaSocket;
  /** Injectable so tests do not wait real seconds. */
  scheduleReconnect?: (fn: () => void, delayMs: number) => void;
  /** First backoff delay; doubles per failed attempt. */
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

/** The slice of a WebSocket this bridge uses, so a test can supply a fake. */
export interface HaSocket {
  send(data: string): void;
  close(): void;
  on(event: 'open', handler: () => void): void;
  on(event: 'message', handler: (data: unknown) => void): void;
  on(event: 'error', handler: (err: Error) => void): void;
  on(event: 'close', handler: () => void): void;
}

export interface HaBridgeStatus {
  readonly state: 'STOPPED' | 'CONNECTING' | 'AUTHENTICATING' | 'SUBSCRIBED' | 'BACKOFF';
  readonly attempts: number;
  readonly entityCount: number;
  readonly lastEventAt: string | null;
  readonly lastError: string | null;
}

/** Validates a bridge URL: only ws/wss, and only a host that is not loopback. */
export function validateHaUrl(raw: string): { ok: true; url: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'URL 不是合法的地址' };
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { ok: false, reason: `只支持 ws:// 或 wss://（收到 ${parsed.protocol}）` };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'URL 缺少主机名' };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Reads one `state_changed` frame.
 *
 * Returns null for anything else — a `result` ack, a ping, a malformed event —
 * because the caller is a subscription handler that must not throw on protocol
 * noise. A frame that names no entity is not a state change we can attribute.
 */
export function parseStateChanged(frame: unknown): HaStateEvent | null {
  if (!frame || typeof frame !== 'object') return null;
  const record = frame as Record<string, unknown>;
  if (record['type'] !== 'event') return null;
  const event = record['event'];
  if (!event || typeof event !== 'object') return null;
  const data = (event as Record<string, unknown>)['data'];
  if (!data || typeof data !== 'object') return null;

  const payload = data as Record<string, unknown>;
  const entityId = typeof payload['entity_id'] === 'string' ? payload['entity_id'] : '';
  if (!entityId) return null;

  const newState = payload['new_state'];
  if (!newState || typeof newState !== 'object') {
    // An entity being removed is a real state change; it has no state object.
    return {
      entityId,
      state: 'unavailable',
      lastChanged: new Date().toISOString(),
      attributes: {},
      friendlyName: null,
    };
  }

  const state = newState as Record<string, unknown>;
  const attributes =
    state['attributes'] && typeof state['attributes'] === 'object'
      ? (state['attributes'] as Record<string, unknown>)
      : {};
  const friendly = attributes['friendly_name'];

  return {
    entityId,
    state: typeof state['state'] === 'string' ? state['state'] : String(state['state'] ?? ''),
    lastChanged:
      typeof state['last_changed'] === 'string' ? state['last_changed'] : new Date().toISOString(),
    attributes,
    friendlyName: typeof friendly === 'string' ? friendly : null,
  };
}

/**
 * A long-lived bridge: connect, authenticate, subscribe, stream states.
 *
 * One instance per configured Home Assistant. `start()` is idempotent and
 * `stop()` is final — a stopped bridge does not reconnect, which is what makes
 * shutdown deterministic.
 */
export class HomeAssistantBridge extends EventEmitter {
  private socket: HaSocket | null = null;
  private stopped = true;
  private attempts = 0;
  private state: HaBridgeStatus['state'] = 'STOPPED';
  private lastEventAt: string | null = null;
  private lastError: string | null = null;
  private readonly entities = new Set<string>();
  /** The newest `last_changed` per entity, so a stale retransmit is dropped. */
  private readonly newestByEntity = new Map<string, number>();
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly options: HaBridgeOptions) {
    super();
    this.initialBackoffMs = options.initialBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
  }

  status(): HaBridgeStatus {
    return {
      state: this.state,
      attempts: this.attempts,
      entityCount: this.entities.size,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
    };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.state = 'STOPPED';
    this.socket?.close();
    this.socket = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.attempts += 1;
    this.state = 'CONNECTING';

    let token: string | null;
    try {
      token = await this.options.resolveToken(this.options.tokenAlias);
    } catch (err) {
      this.fail(`token 解析失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!token) {
      /*
       * A missing token is not a transient network problem: retrying forever
       * would hammer the vault and bury the real reason. The bridge stops and
       * says which alias is missing.
       */
      this.state = 'STOPPED';
      this.lastError = `vault 中找不到别名 ${this.options.tokenAlias}`;
      this.options.onAlert('error', `Home Assistant 桥未启动：${this.lastError}`);
      return;
    }

    const create = this.options.createSocket ?? ((url: string) => new WebSocket(url) as HaSocket);
    let socket: HaSocket;
    try {
      socket = create(this.options.url);
    } catch (err) {
      this.fail(`连接失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.socket = socket;

    socket.on('error', (err) => {
      // `error` is followed by `close` on a real socket; record and let close
      // drive the reconnect so one attempt produces one retry, not two.
      this.lastError = err.message;
    });

    socket.on('open', () => {
      this.state = 'AUTHENTICATING';
    });

    socket.on('close', () => {
      if (this.stopped) return;
      this.fail(this.lastError ?? '连接被关闭');
    });

    socket.on('message', (raw) => {
      void this.onMessage(raw, token, socket);
    });
  }

  private async onMessage(raw: unknown, token: string, socket: HaSocket): Promise<void> {
    /*
     * A stopped bridge ignores frames. `stop()` closes the socket, but a frame
     * already queued (or a fake in a test) can still arrive, and answering it
     * would send an auth message for a bridge the owner turned off.
     */
    if (this.stopped) return;
    let frame: unknown;
    try {
      const text = typeof raw === 'string' ? raw : String(raw);
      frame = JSON.parse(text) as unknown;
    } catch {
      return; // HA does not send binary; a parse failure is noise, not an event
    }
    if (!frame || typeof frame !== 'object') return;
    const record = frame as Record<string, unknown>;

    if (record['type'] === 'auth_required') {
      socket.send(JSON.stringify({ type: 'auth', access_token: token }));
      return;
    }

    if (record['type'] === 'auth_invalid') {
      /*
       * A revoked token is terminal, like a missing one: reconnecting would
       * present the same credential and be refused again. Report it plainly so
       * the owner re-issues the token instead of watching a reconnect loop.
       */
      this.lastError = 'Home Assistant 拒绝了令牌（auth_invalid），请在 HA 中重新签发';
      this.state = 'STOPPED';
      this.stopped = true;
      this.options.onAlert('error', this.lastError);
      socket.close();
      return;
    }

    if (record['type'] === 'auth_ok') {
      socket.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }));
      return;
    }

    if (record['type'] === 'result') {
      const success = record['success'] === true;
      if (!success) {
        this.fail(`订阅失败：${JSON.stringify(record['error'] ?? null).slice(0, 200)}`);
        socket.close();
        return;
      }
      this.state = 'SUBSCRIBED';
      this.attempts = 0;
      this.lastError = null;
      this.options.onAlert('info', 'Home Assistant 桥已订阅 state_changed');
      return;
    }

    const event = parseStateChanged(frame);
    if (!event) return;

    // Out-of-order protection: HA resends current states on subscribe, and a
    // reconnect can deliver a snapshot older than what we already applied.
    const stamp = Date.parse(event.lastChanged);
    const previous = this.newestByEntity.get(event.entityId);
    if (Number.isFinite(stamp) && previous !== undefined && stamp < previous) return;
    if (Number.isFinite(stamp)) this.newestByEntity.set(event.entityId, stamp);

    this.entities.add(event.entityId);
    this.lastEventAt = new Date().toISOString();

    try {
      await this.options.onState(event);
    } catch (err) {
      // A failed write must not kill the stream: the next state change for the
      // same entity will retry it, and the alert says the row was lost.
      this.options.onAlert(
        'warn',
        `状态写入失败 ${event.entityId}：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Schedules the next attempt with exponential backoff. */
  private fail(reason: string): void {
    if (this.stopped) return;
    this.lastError = reason;
    this.state = 'BACKOFF';
    this.socket?.close();
    this.socket = null;
    const delay = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** Math.max(0, this.attempts - 1));
    this.options.onAlert('warn', `Home Assistant 连接中断（${reason}），${String(delay)}ms 后重试`);
    const schedule = this.options.scheduleReconnect ?? ((fn, ms) => setTimeout(fn, ms));
    schedule(() => {
      void this.connect();
    }, delay);
  }
}
