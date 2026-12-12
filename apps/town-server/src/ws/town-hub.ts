import { createHash } from 'node:crypto';
import { EdgeFrameSchema, type WsChannel, type WsEnvelope } from '@ai-town/shared-types';
import { hashToken } from '@ai-town/vault-security';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import { verifySessionToken, WS_TICKET_PREFIX } from '../auth-hook.js';
import { deliverOtp } from '@ai-town/zone-gateway';
import { classifyPerceptionMessage, toConciergeCategory } from '@ai-town/municipal-zones';
import { upsertLifeConciergeItem } from '@ai-town/municipal-zones';
import type { TownServerContext } from '../context.js';
import { IpFailureRateLimiter, clientIpFor } from '../services/rate-limiter.js';

export type TownClientKind = 'web3d' | 'mobile_pixel';

export interface ConnectedTownClient {
  readonly socket: WebSocket;
  readonly clientKind: TownClientKind;
  /**
   * This connection's own CyberPulse cadence, clamped to a safe range.
   *
   * `/ws/town?pulseMs=150` is what the Android matrix drawer sends while it is open. The
   * handshake ignored it, so the drawer received the 500ms mobile cadence and was a slow
   * picture of a fast stream.
   */
  readonly pulseMs: number;
  /** Per-connection flush timer at `pulseMs`; cleared when the socket closes. */
  timer: NodeJS.Timeout | null;
  /** The last `pulseSeq` this connection was sent; the ring is read from here. */
  cursor: number;
}

export interface CyberPulseItem {
  readonly kind: 'THINKING' | 'TRAFFIC' | 'MATRIX';
  readonly data: Record<string, unknown>;
}

const MAX_CYBERPULSE_FRAME_BYTES = 4096;
const WEB_CYBERPULSE_MS = 150;
const MOBILE_CYBERPULSE_MS = 500;

/**
 * Bounds for a client-requested cadence.
 *
 * 100ms is the fastest a JS interval can be trusted to keep without starving the event
 * loop when several clients ask for it; 2000ms is slower than any UI redraw and would
 * just mean a stale picture. A request outside the range is clamped rather than refused:
 * a tablet asking for 50ms wants "as fast as possible", not an error.
 */
const MIN_PULSE_MS = 100;
const MAX_PULSE_MS = 2000;

function clampPulseMs(raw: unknown, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_PULSE_MS, Math.max(MIN_PULSE_MS, Math.round(parsed)));
}

const SENSOR_WRAPPER_RE = /<\/?UNTRUSTED_SENSOR_DATA>/g;

/** Removes the model-facing untrusted marker from text shown to the owner. */
function stripSensorWrapper(value: string): string {
  return value.replace(SENSOR_WRAPPER_RE, '').trim();
}

/**
 * Per-address failures allowed on `/ws/edge` before the upgrade is refused.
 *
 * The client fixes stop a current daemon from looping, but an old binary or the
 * Android app cannot be updated by deploying this server — and a rejected credential
 * still costs a database query per attempt. Refusing the upgrade outright for a
 * cooldown is the layer that holds whatever the client does. Twelve attempts a minute
 * is far above a legitimate reconnect (which happens at most every few seconds after
 * a network blip) and far below the 4200/min measured during the flood.
 */
const EDGE_AUTH_MAX_FAILURES = 12;
const EDGE_AUTH_WINDOW_MS = 60_000;

export class TownWebSocketHub {
  private readonly ctx: TownServerContext;
  /** Auth failures per source address, so a bad credential cannot be retried cheaply. */
  private readonly edgeAuthLimiter = new IpFailureRateLimiter({
    maxFailures: EDGE_AUTH_MAX_FAILURES,
    windowMs: EDGE_AUTH_WINDOW_MS,
  });
  private readonly townClients = new Set<ConnectedTownClient>();
  private readonly edgeSockets = new Map<string, WebSocket>();

  /** The live socket for one paired device, if it is connected right now. */
  edgeSocketFor(deviceId: string): WebSocket | undefined {
    return this.edgeSockets.get(deviceId);
  }

  /**
   * Push an approval / screen-assist card to every connected edge device
   * (spec §10.3 `EDGE_APPROVAL_PUSH`).
   *
   * The pixel app can show and act on an approval without the owner opening the
   * web console, which is the point of the whole edge protocol — a card that
   * only ever appears in the browser makes the companion app decorative. Goes
   * out on `town.alert.stream` too, so a browser tab that is open stays in sync
   * with the phone.
   *
   * Delivered best-effort: an offline device simply misses the push and picks
   * the pending list up on its next `EDGE_HELLO`, so a send failure here must
   * never abort the approval itself.
   */
  pushApprovalToEdgeDevices(payload: Record<string, unknown>): number {
    const body = JSON.stringify({ type: 'EDGE_APPROVAL_PUSH', ...payload });
    let delivered = 0;
    for (const socket of this.edgeSockets.values()) {
      if (socket.readyState === 1) {
        try {
          socket.send(body);
          delivered += 1;
        } catch {
          // One dead socket must not stop the rest.
        }
      }
    }
    this.publishAlert('APPROVAL_REQUIRED', payload);
    return delivered;
  }
  private readonly seenEdgeEventIds = new Set<string>();
  /*
   * One bounded ring per client kind; each connection remembers the last `seq` it sent.
   *
   * That cursor is what lets a 150ms drawer and a 600ms phone read the same stream
   * independently, instead of racing for one `splice`d queue.
   */
  private readonly pulseRing: Record<TownClientKind, Array<{ seq: number; item: CyberPulseItem }>> = {
    web3d: [],
    mobile_pixel: [],
  };
  private pulseSeq = 0;
  private seqCounter = 0;

  constructor(ctx: TownServerContext) {
    this.ctx = ctx;
  }

  /** Nothing to start: the cadence belongs to each connection, not to a global timer. */
  start(): void {
    // Per-connection timers are created in the `/ws/town` handshake.
  }

  stop(): void {
    this.pulseRing.web3d.length = 0;
    this.pulseRing.mobile_pixel.length = 0;
    for (const client of this.townClients) {
      if (client.timer) {
        clearInterval(client.timer);
        client.timer = null;
      }
      try {
        client.socket.close(1001, 'Server shutting down');
      } catch {
        // ignore close errors
      }
    }
    this.townClients.clear();
    for (const ws of this.edgeSockets.values()) {
      try {
        ws.close(1001, 'Server shutting down');
      } catch {
        // ignore close errors
      }
    }
    this.edgeSockets.clear();
  }

  private nextEnvelope(
    channel: WsChannel,
    type: string,
    payload: Record<string, unknown>,
  ): WsEnvelope {
    this.seqCounter += 1;
    return {
      channel,
      type,
      ts: new Date().toISOString(),
      seq: this.seqCounter,
      payload: this.scrubRecord(payload),
    };
  }

  private scrubValue(val: unknown): unknown {
    if (typeof val === 'string') {
      return this.ctx.scrubber.scrub(val);
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.scrubValue(item));
    }
    if (val && typeof val === 'object') {
      return this.scrubRecord(val as Record<string, unknown>);
    }
    return val;
  }

  private scrubRecord(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = this.scrubValue(v);
    }
    return out;
  }

  private broadcastEnvelope(envelope: WsEnvelope, filterKind?: TownClientKind): void {
    const serialized = JSON.stringify(envelope);
    for (const client of this.townClients) {
      if (filterKind && client.clientKind !== filterKind) continue;
      if (client.socket.readyState === 1) {
        client.socket.send(serialized);
      }
    }
  }

  publishVisual(type: string, payload: Record<string, unknown>): void {
    this.broadcastEnvelope(this.nextEnvelope('town.visual.stream', type, payload));
  }

  publishChat(type: string, payload: Record<string, unknown>): void {
    this.broadcastEnvelope(this.nextEnvelope('town.chat.stream', type, payload));
  }

  publishAlert(type: string, payload: Record<string, unknown>): void {
    this.broadcastEnvelope(this.nextEnvelope('town.alert.stream', type, payload));
  }

  publishScreen(type: string, payload: Record<string, unknown>): void {
    this.broadcastEnvelope(this.nextEnvelope('town.screen.stream', type, payload));
  }

  pushCyberPulse(item: CyberPulseItem): void {
    const scrubbed: CyberPulseItem = {
      kind: item.kind,
      data: this.scrubRecord(item.data),
    };
    this.pulseSeq += 1;
    for (const kind of ['web3d', 'mobile_pixel'] as const) {
      const ring = this.pulseRing[kind];
      ring.push({ seq: this.pulseSeq, item: scrubbed });
      // Drop the oldest: a client this far behind is not reading anyway.
      const cap = kind === 'web3d' ? 500 : 200;
      if (ring.length > cap) ring.splice(0, ring.length - cap);
    }
  }

  /**
   * Flushes one client kind's pulse queue.
   *
   * Sends the first envelope and returns it, but every non-empty kind is sent: the old
   * version picked ONE of the three by comparing lengths and spliced the queue, so the
   * other two kinds were dropped outright — measured on the live town, a burst carrying
   * matrix lines and thinking pulses delivered only whichever array happened to be
   * longest, and the rest was gone.
   *
   * Oversized kinds are trimmed by popping entries and are *not* dropped: a frame that
   * cannot fit is rebuilt with fewer items rather than skipped, which is what made the
   * loss silent before.
   */
  flushCyberPulse(clientKind: TownClientKind, client?: ConnectedTownClient): WsEnvelope | null {
    const ring = this.pulseRing[clientKind];
    // Nothing to send to: consuming the ring on behalf of nobody would drop entries that a
    // real connection still needs.
    if (ring.length === 0 || !client) return null;

    const pending = ring.filter((entry) => entry.seq > client.cursor);
    if (pending.length === 0) return null;
    // Advance before sending: a send that throws must not replay the same batch forever.
    client.cursor = pending[pending.length - 1]!.seq;
    const batch = pending.map((entry) => entry.item);

    // Assigned to locals: `ws-frame-contract.test.ts` finds producers by the shape
    // `type = 'NAME'`, and that check is what keeps a renamed frame from blanking a panel.
    let type = 'THINKING_PULSE_BATCH';
    const thinkingType = type;
    type = 'CIRCUIT_TRAFFIC';
    const trafficType = type;
    type = 'MATRIX_STREAM_BATCH';
    const matrixType = type;
    type Group = { type: string; payloadKey: string; items: Record<string, unknown>[] };
    const pick = (kind: string, key: string): Group => ({
      type: kind === 'TRAFFIC' ? trafficType : kind === 'MATRIX' ? matrixType : thinkingType,
      payloadKey: key,
      items: batch.filter((i) => i.kind === kind).map((i) => i.data),
    });
    const groups: Group[] = [
      pick('THINKING', 'items'),
      pick('TRAFFIC', 'roads'),
      pick('MATRIX', 'lines'),
    ];

    let first: WsEnvelope | null = null;
    for (const group of groups) {
      if (group.items.length === 0) continue;

      const bounded = [...group.items];
      let envelope = this.nextEnvelope('town.cyberpulse.stream', group.type, {
        [group.payloadKey]: bounded,
      });
      while (
        bounded.length > 1 &&
        Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_CYBERPULSE_FRAME_BYTES
      ) {
        bounded.pop();
        envelope = this.nextEnvelope('town.cyberpulse.stream', group.type, {
          [group.payloadKey]: bounded,
        });
      }

      if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > MAX_CYBERPULSE_FRAME_BYTES) {
        envelope = this.nextEnvelope('town.cyberpulse.stream', group.type, {
          [group.payloadKey]: [{ truncated: true }],
        });
      }

      // This connection only. A broadcast is what tied two clients to one cadence.
      if (client.socket.readyState === 1) {
        client.socket.send(JSON.stringify(envelope));
      }
      if (first === null) first = envelope;
    }
    return first;
  }


  /**
   * True when the token is a valid `<deviceId>:<clientSecret>` for a PAIRED
   * edge device. Read-only access only: this credential cannot reach any
   * mutation route, it only opens the visual/pulse socket.
   */
  private async verifyEdgeDeviceCredential(token: string): Promise<boolean> {
    const separator = token.indexOf(':');
    if (separator <= 0) return false;

    const deviceId = token.slice(0, separator);
    const secret = token.slice(separator + 1);
    if (!deviceId || !secret) return false;

    // Same hash the pairing route stored; never compare raw secrets.
    const res = await this.ctx.pool.query(
      `SELECT 1 FROM edge_pairing_tokens
        WHERE device_id = $1 AND status = 'PAIRED' AND client_secret_hash = $2
        LIMIT 1`,
      [deviceId, createHash('sha256').update(secret).digest('hex')],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async buildWorldSnapshot(): Promise<Record<string, unknown>> {
    const [zonesRes, agentsRes, leasesRes] = await Promise.all([
      this.ctx.pool.query(
        `SELECT zone_id, display_name, category, adapter_type, lifecycle_mode,
                runtime_status, max_action_slots, grid_x, grid_z, ui_schema_json,
                /*
                 * Pushed to every client on connect and on change. Without it the
                 * console replaces its zone list with this snapshot and loses the
                 * screen-relay flag it had just fetched over HTTP.
                 */
                has_gui_screen
         FROM zones ORDER BY zone_id`,
      ),
      this.ctx.pool.query(
        `SELECT agent_id, display_name, role, home_zone_id, current_zone_id,
                pinned_zone_id, waiting_for_zone_id, wait_priority, lifecycle_state, active_task_id
         FROM agents WHERE archived_at IS NULL ORDER BY agent_id`,
      ),
      this.ctx.pool.query(
        `SELECT lease_id, zone_id, agent_id, plane, lease_mode, expires_at
         FROM zone_leases WHERE released_at IS NULL`,
      ),
    ]);

    return {
      zones: zonesRes.rows,
      agents: agentsRes.rows,
      activeLeases: leasesRes.rows,
      emergencyStopped: this.ctx.emergencyStopped,
    };
  }

  registerRoutes(app: FastifyInstance): void {
    this.start();

    app.get('/ws/town', { websocket: true }, async (socket, request) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;

      // A socket URL is recorded by every proxy and lands in browser history, so
      // the long-lived session token is not accepted there any more — the client
      // asks for a 90-second ticket first (`POST /api/ws-ticket`) and connects
      // with `?ticket=`. A paired device's `deviceId:clientSecret` stays allowed
      // in `?token=` because shipped APKs use it and it is revocable per device.
      const queryToken = query['token'];
      const deviceCredInQuery =
        typeof queryToken === 'string' && queryToken.includes(':') ? queryToken : undefined;
      if (queryToken && !deviceCredInQuery) {
        socket.close(4001, 'Session tokens are not accepted in a URL; mint a ticket via POST /api/ws-ticket');
        return;
      }

      const rawToken =
        query['ticket'] ??
        deviceCredInQuery ??
        request.cookies?.['town_session'] ??
        (typeof request.headers.authorization === 'string' &&
        request.headers.authorization.startsWith('Bearer ')
          ? request.headers.authorization.slice(7).trim()
          : undefined);

      if (!rawToken) {
        socket.close(4001, 'Missing authentication token');
        return;
      }

      // Two credential kinds are accepted here. An owner session (web console)
      // or a paired device credential `deviceId:clientSecret` — a phone has no
      // session and must not need one baked into its APK at build time.
      const user = await verifySessionToken(this.ctx, rawToken);
      /*
       * Redeem the ticket, and decide from the row itself whether we won.
       *
       * `verifySessionToken` only reads, then this revoked — a check-then-act that
       * let two handshakes arriving together both pass the read before either wrote.
       * A ticket is supposed to buy exactly one socket, so the revocation is the
       * decision: `WHERE revoked_at IS NULL` makes PostgreSQL pick a single winner
       * (`rowCount` 1) and the loser sees 0 and is refused. The same statement also
       * covers the sequential case that already worked.
       */
      let ticketRedeemed = true;
      if (user && rawToken.startsWith(WS_TICKET_PREFIX)) {
        const redeemed = await this.ctx.pool
          .query(
            `UPDATE auth_sessions SET revoked_at = NOW()
              WHERE session_id = $1 AND revoked_at IS NULL`,
            [user.sessionId],
          )
          .catch(() => ({ rowCount: 0 }));
        ticketRedeemed = (redeemed.rowCount ?? 0) > 0;
      }
      if (user && !ticketRedeemed) {
        socket.close(4001, 'Ticket already used');
        return;
      }
      if (!user) {
        const isDevice = await this.verifyEdgeDeviceCredential(rawToken);
        if (!isDevice) {
          socket.close(4001, 'Invalid or expired token');
          return;
        }
      }

      const clientKind: TownClientKind =
        query['client'] === 'mobile_pixel' ? 'mobile_pixel' : 'web3d';
      /*
       * The client's own cadence, honoured for this connection.
       *
       * The two process-wide intervals below stay as the default for a client that sends
       * nothing; a client that asks is served at what it asked for.
       */
      const defaultPulseMs = clientKind === 'web3d' ? WEB_CYBERPULSE_MS : MOBILE_CYBERPULSE_MS;
      const client: ConnectedTownClient = {
        socket,
        clientKind,
        pulseMs: clampPulseMs(query['pulseMs'], defaultPulseMs),
        timer: null,
        // Start at the newest entry: a new connection should not receive history.
        cursor: this.pulseSeq,
      };
      this.townClients.add(client);
      client.timer = setInterval(() => {
        this.flushCyberPulse(clientKind, client);
      }, client.pulseMs);
      client.timer.unref();

      try {
        const snapshot = await this.buildWorldSnapshot();
        socket.send(
          JSON.stringify(this.nextEnvelope('town.visual.stream', 'WORLD_SNAPSHOT', snapshot)),
        );
      } catch {
        // keep connection alive even if initial snapshot query fails
      }

      socket.on('message', (rawData) => {
        try {
          const parsed = JSON.parse(rawData.toString()) as { type?: string };
          if (parsed.type === 'PING') {
            socket.send(
              JSON.stringify(this.nextEnvelope('town.visual.stream', 'PONG', {})),
            );
          }
        } catch {
          // ignore malformed client frames
        }
      });

      socket.on('close', () => {
        if (client.timer) {
          clearInterval(client.timer);
          client.timer = null;
        }
        this.townClients.delete(client);
      });
    });

    app.get('/ws/edge', { websocket: true }, async (socket, request) => {
      /*
       * Checked before the credential is even parsed. The upgrade has already
       * happened (this handler runs after it), so the socket exists either way; the
       * saving is the database query and the log line, and the client sees a clean
       * refusal instead of an unexplained drop.
       */
      const sourceIp = clientIpFor(request, false);
      const gate = this.edgeAuthLimiter.check(sourceIp);
      if (!gate.allowed) {
        socket.close(4003, 'Too many failed edge authentications');
        return;
      }

      const authHeader = request.headers.authorization ?? '';
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const rawCred = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : (query['token'] ?? '');
      const colonIdx = rawCred.indexOf(':');
      if (colonIdx <= 0) {
        socket.close(4001, 'Missing device credentials');
        return;
      }

      const deviceId = rawCred.slice(0, colonIdx);
      const clientSecret = rawCred.slice(colonIdx + 1);
      const secretHash = hashToken(clientSecret);

      const authRes = await this.ctx.pool.query(
        `SELECT token_id, device_type FROM edge_pairing_tokens
         WHERE device_id = $1 AND client_secret_hash = $2 AND status = 'PAIRED'
         LIMIT 1`,
        [deviceId, secretHash],
      );
      if (authRes.rowCount === 0) {
        // Counted: a credential that keeps failing must get progressively more
        // expensive, not free.
        this.edgeAuthLimiter.recordFailure(sourceIp);
        socket.close(4003, 'Unauthorized edge device');
        return;
      }

      // A working credential clears the history, so one bad minute cannot linger.
      this.edgeAuthLimiter.recordSuccess(sourceIp);
      this.edgeSockets.set(deviceId, socket);

      socket.on('message', async (rawData) => {
        try {
          const parsedJson = JSON.parse(rawData.toString()) as unknown;
          const validated = EdgeFrameSchema.safeParse(parsedJson);
          if (!validated.success) {
            socket.send(JSON.stringify({ type: 'EDGE_ERROR', error: 'INVALID_FRAME' }));
            return;
          }

          const frame = validated.data;
          // Identity comes from the credential that opened the socket, never from
          // the frame body: a paired phone could otherwise send another device's
          // id and write telemetry into that row or answer that device's
          // approvals. A frame that disagrees is a broken (or hostile) client.
          if ('deviceId' in frame && frame.deviceId !== deviceId) {
            socket.send(JSON.stringify({ type: 'EDGE_ERROR', error: 'DEVICE_MISMATCH' }));
            return;
          }
          if (frame.type === 'EDGE_HELLO') {
            await this.ctx.pool.query(
              `INSERT INTO perception_hot_states
                 (device_id, device_type, online_status, latest_metrics, last_seen_at)
               VALUES ($1, $2, 'ONLINE', $3::jsonb, NOW())
               ON CONFLICT (device_id) DO UPDATE
               SET device_type = EXCLUDED.device_type,
                   online_status = 'ONLINE',
                   latest_metrics = EXCLUDED.latest_metrics,
                   last_seen_at = NOW()`,
              [
                deviceId,
                frame.deviceType,
                JSON.stringify({
                  version: frame.version,
                  capabilities: frame.capabilities,
                  permissionHealth: frame.permissionHealth ?? {},
                }),
              ],
            );
          } else if (frame.type === 'EDGE_TELEMETRY') {
            await this.ctx.pool.query(
              `UPDATE perception_hot_states
               SET online_status = 'ONLINE',
                   latest_metrics = latest_metrics || $2::jsonb,
                   last_seen_at = NOW()
               WHERE device_id = $1`,
              [
                deviceId,
                JSON.stringify({
                  cpuPercent: frame.cpuPercent,
                  memoryUsedRatio: frame.memoryUsedRatio,
                  batteryPercent: frame.batteryPercent,
                  diskUsedRatio: frame.diskUsedRatio,
                  occurredAt: frame.occurredAt,
                }),
              ],
            );
          } else if (frame.type === 'EDGE_CMD_RES') {
            // WP-07: a device answered a forwarded command. Publish the outcome so
            // the console can show it; the output is scrubbed before it leaves.
            const rendered =
              typeof frame.output === 'string'
                ? frame.output
                : JSON.stringify(frame.output ?? null);
            this.publishVisual('EDGE_CMD_RESULT', {
              deviceId,
              requestId: frame.requestId,
              ok: frame.ok,
              error: frame.error ?? null,
              output: this.ctx.scrubber.scrub(rendered).slice(0, 4000),
            });
          } else if (frame.type === 'EDGE_EVENT') {
            const dedupKey = `${deviceId}:${frame.idempotencyId}`;
            let duplicate = this.seenEdgeEventIds.has(dedupKey);
            if (!duplicate) {
              const existing = await this.ctx.pool.query(
                `SELECT 1 FROM archive_events
                 WHERE source_id = $1 AND payload_json->>'idempotencyId' = $2
                 LIMIT 1`,
                [deviceId, frame.idempotencyId],
              );
              duplicate = (existing.rowCount ?? 0) > 0;
            }

            if (!duplicate) {
              this.seenEdgeEventIds.add(dedupKey);
              if (this.seenEdgeEventIds.size > 5000) {
                const first = this.seenEdgeEventIds.values().next().value;
                if (first) this.seenEdgeEventIds.delete(first);
              }

              const scrubbedText = this.ctx.scrubber.scrub(frame.text);
              const wrappedText = `<UNTRUSTED_SENSOR_DATA>${scrubbedText}</UNTRUSTED_SENSOR_DATA>`;

              await this.ctx.pool.query(
                `INSERT INTO archive_events
                   (event_category, source_id, is_untrusted_ext, summary_text, payload_json)
                 VALUES ($1, $2, TRUE, $3, $4::jsonb)`,
                [
                  `EDGE_${frame.category}`,
                  deviceId,
                  wrappedText.slice(0, 500),
                  JSON.stringify({
                    idempotencyId: frame.idempotencyId,
                    category: frame.category,
                    sender: this.ctx.scrubber.scrub(frame.sender),
                    text: wrappedText,
                    occurredAt: frame.occurredAt,
                  }),
                ],
              );

              // A verification code for a suspended task takes priority over the
              // sentinel path: the waiting task needs it within a second, and it
              // must not be duplicated into the general perception stream.
              if (frame.category === 'SMS') {
                const otp = await deliverOtp({
                  pool: this.ctx.pool,
                  text: wrappedText,
                  deviceId,
                }).catch(() => ({ delivered: false } as const));

                if (otp.delivered) {
                  this.publishVisual('AGENT_STATE_CHANGED', {
                    taskId: otp.taskId,
                    lifecycleState: 'WAITING_ASYNC',
                    otpDelivered: true,
                  });
                  /*
                   * Wake the agent actually parked on this task.
                   *
                   * This was a `USER_DIRECTIVE` to `sentinel`, which has no task to
                   * resume: the code landed on the task row and the worker that was
                   * waiting for it slept until its grant expired. The assignee is read
                   * from the task, and a task with no assignee falls back to the old
                   * sentinel directive so an orphaned grant is still surfaced.
                   */
                  const assignee = await this.ctx.pool
                    .query<{ assigned_agent_id: string | null }>(
                      `SELECT assigned_agent_id FROM tasks WHERE task_id = $1`,
                      [otp.taskId],
                    )
                    .then((res) => res.rows[0]?.assigned_agent_id ?? null)
                    .catch(() => null);

                  if (assignee) {
                    await this.ctx.eventQueue.enqueueEvent(this.ctx.pool, {
                      eventType: 'TASK_DISPATCH',
                      targetAgentId: assignee,
                      coalesceKey: `otp:${otp.taskId}`,
                      priority: 100,
                      payload: {
                        taskId: otp.taskId,
                        kind: 'OTP_DELIVERED',
                        note: '验证码已投递到任务的 objective_spec.otpDelivery',
                      },
                    });
                  } else {
                    await this.ctx.eventQueue.enqueueEvent(this.ctx.pool, {
                      eventType: 'USER_DIRECTIVE',
                      targetAgentId: 'sentinel',
                      coalesceKey: `otp:${otp.taskId}`,
                      priority: 90,
                      payload: { taskId: otp.taskId, kind: 'OTP_DELIVERED_ORPHAN' },
                    });
                  }
                  socket.send(
                    JSON.stringify({
                      type: 'EDGE_ACK',
                      idempotencyId: frame.idempotencyId,
                      duplicate,
                      otpBridged: true,
                    }),
                  );
                  return;
                }
              }

              // Spec 7.1 / chain 7: local zero-token rules run before the
              // sentinel path. A bill or parcel notice becomes a life-ledger
              // entry (dedup-merged), so the owner is reminded even if no agent
              // ever reads the perception event.
              if (frame.category === 'SMS' || frame.category === 'APP_NOTIFY') {
                // Classify the raw text, not the wrapped one: the
                // `<UNTRUSTED_SENSOR_DATA>` marker is for the model, and it must
                // not end up in a ledger title the owner reads.
                const classified = classifyPerceptionMessage(frame.text);
                if (classified.category !== 'UNKNOWN' && classified.confidence >= 0.6) {
                  const ownerTz = String(
                    await this.ctx.configStore
                      .getValue('global.owner_timezone')
                      .catch(() => 'Asia/Shanghai'),
                  );
                  await upsertLifeConciergeItem(this.ctx.pool, ownerTz, {
                    category: toConciergeCategory(classified.category),
                    dedupFingerprint: classified.dedupFingerprint,
                    title: stripSensorWrapper(this.ctx.scrubber.scrub(classified.title)).slice(0, 180),
                    calendarType: 'SOLAR',
                    ...(classified.solarDate ? { solarDate: classified.solarDate } : {}),
                    recurrenceRule: 'ONCE',
                    autoErrandPolicy: 'REMIND_ONLY',
                    notes: {
                      source: 'PERCEPTION_RULE_ENGINE',
                      deviceId,
                      perceptionCategory: classified.category,
                      matchedKeywords: classified.matchedKeywords,
                    },
                  }).catch(() => null);

                  this.publishVisual('LIFE_CONCIERGE_CAPTURED', {
                    category: classified.category,
                    deviceId,
                    hasDueDate: Boolean(classified.solarDate),
                  });
                }
              }

              await this.ctx.eventQueue.enqueueEvent(this.ctx.pool, {
                eventType: 'PERCEPTION_ALERT',
                targetAgentId: 'sentinel',
                coalesceKey: `edge:${deviceId}:${frame.category}`,
                payload: {
                  deviceId,
                  category: frame.category,
                  wrappedText,
                },
              });
            }

            socket.send(
              JSON.stringify({
                type: 'EDGE_ACK',
                idempotencyId: frame.idempotencyId,
                duplicate,
              }),
            );
          }
        } catch {
          socket.send(JSON.stringify({ type: 'EDGE_ERROR', error: 'PROCESSING_FAILED' }));
        }
      });

      socket.on('close', () => {
        this.edgeSockets.delete(deviceId);
      });
    });
  }
}
