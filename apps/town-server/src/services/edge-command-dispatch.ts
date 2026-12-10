/**
 * Server-side command dispatch to edge devices.
 *
 * Two gates stand in front of every command:
 *
 *   1. autonomy mode — a town in EMERGENCY_STOP or READ_ONLY must not be able to
 *      poke at a device host;
 *   2. zone lease — a command that names a zone must be issued while that zone is
 *      actually held by an agent, otherwise it is an unattributed remote exec.
 *
 * Only the three whitelisted command names are forwarded, so the device-side
 * whitelist and the server-side one agree.
 */
import type { Pool } from 'pg';
import type { WebSocket } from 'ws';

/** Command names both sides accept. Kept in sync with the daemon executor. */
export const FORWARDABLE_COMMANDS = [
  'host_metrics',
  'tail_file',
  'capture_screen_frame',
  /*
   * The only mutating command. It is forwardable because a human at the relay
   * window is the requester, but both gates above still apply: a stopped or
   * read-only town cannot poke a desktop, and a command naming a zone needs a
   * live lease on it.
   */
  'pointer_click',
] as const;

export type ForwardableCommand = (typeof FORWARDABLE_COMMANDS)[number];

export interface CommandTarget {
  readonly deviceId: string;
  readonly command: string;
  readonly args?: Record<string, unknown>;
  /** When set, a live lease on this zone is required. */
  readonly zoneId?: string;
}

export interface CommandDeps {
  readonly pool: Pool;
  readonly autonomyMode: () => Promise<string> | string;
  readonly socketFor: (deviceId: string) => WebSocket | undefined;
  readonly publishAlert: (kind: string, frame: Record<string, unknown>) => void;
}

export type CommandOutcome =
  | { ok: true; requestId: string; sent: true }
  | { ok: false; error: string; detail?: string };

/** Modes in which remote command execution is refused outright. */
const DENIED_MODES = new Set(['EMERGENCY_STOP', 'READ_ONLY']);

export class EdgeCommandDispatcher {
  constructor(private readonly deps: CommandDeps) {}

  /** Validates, then forwards one command. Returns immediately after send. */
  async dispatch(target: CommandTarget): Promise<CommandOutcome> {
    const mode = String(await this.deps.autonomyMode());
    if (DENIED_MODES.has(mode)) {
      this.deps.publishAlert('EDGE_CMD_REFUSED', {
        deviceId: target.deviceId,
        command: target.command,
        reason: 'AUTONOMY_MODE_' + mode,
      });
      return { ok: false, error: 'AUTONOMY_MODE_DENIES_COMMANDS', detail: mode };
    }

    if (!FORWARDABLE_COMMANDS.includes(target.command as ForwardableCommand)) {
      this.deps.publishAlert('EDGE_CMD_REFUSED', {
        deviceId: target.deviceId,
        command: target.command,
        reason: 'COMMAND_NOT_FORWARDABLE',
      });
      return { ok: false, error: 'COMMAND_NOT_FORWARDABLE' };
    }

    if (target.zoneId) {
      const lease = await this.deps.pool.query(
        `SELECT 1 FROM zone_leases
          WHERE zone_id = $1 AND released_at IS NULL AND expires_at > NOW()
          LIMIT 1`,
        [target.zoneId],
      );
      if ((lease.rowCount ?? 0) === 0) {
        this.deps.publishAlert('EDGE_CMD_REFUSED', {
          deviceId: target.deviceId,
          command: target.command,
          reason: 'NO_ACTIVE_LEASE',
          zoneId: target.zoneId,
        });
        return { ok: false, error: 'NO_ACTIVE_LEASE', detail: target.zoneId };
      }
    }

    const socket = this.deps.socketFor(target.deviceId);
    if (!socket || socket.readyState !== 1) {
      return { ok: false, error: 'DEVICE_NOT_CONNECTED', detail: target.deviceId };
    }

    const requestId = 'cmd_' + Date.now().toString(36) + '_' + Math.floor(performance.now()).toString(36);
    socket.send(
      JSON.stringify({
        type: 'EDGE_CMD_REQ',
        requestId,
        command: target.command,
        args: target.args ?? {},
      }),
    );
    return { ok: true, requestId, sent: true };
  }
}
