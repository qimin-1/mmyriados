/**
 * Wires the Home Assistant bridge to the town's own tables and rules.
 *
 * The bridge speaks the HA protocol; this module decides what a state change
 * means for the town. Two rules from the spec shape it:
 *
 *   * Sensor readings are untrusted input (§6.1). Each entity becomes its own
 *     row in `perception_hot_states`, so the sentinel reads a fridge through the
 *     same query it reads a phone's telemetry through — no separate privileged
 *     channel, so no escalation by claiming to be an appliance.
 *   * Actions follow the autonomy mode (§1.3). A service call in
 *     BALANCED_GUARDED / STRICT_SUPERVISED parks on `approval_requests` with
 *     `PROD_CONFIG`; FULL_OPEN_SANDBOX runs it.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

import {
  HomeAssistantBridge,
  validateHaUrl,
  type HaBridgeStatus,
  type HaSocket,
  type HaStateEvent,
} from './home-assistant-bridge.js';
import {
  listHaEntities,
  markHaEntitiesOffline,
  parkHaServiceCall,
  upsertHaEntityState,
} from './home-assistant-repo.js';

/** Autonomy modes in which an actuating call needs approval first. */
function needsApproval(mode: string): boolean {
  return mode === 'BALANCED_GUARDED' || mode === 'STRICT_SUPERVISED';
}

export interface HaServiceDeps {
  readonly pool: Pool;
  readonly configStore: {
    getValue(key: string): Promise<unknown>;
    patchConfig(key: string, value: unknown, updatedBy: string): Promise<unknown>;
  };
  readonly vaultCipher: { readAll(): Record<string, string> };
  readonly scrubber: { scrub(input: string): string };
  readonly onAlert: (level: 'info' | 'warn' | 'error', reason: string) => void;
  /** Injectable for tests. */
  createSocket?: (url: string) => HaSocket;
  scheduleReconnect?: (fn: () => void, delayMs: number) => void;
}

export interface HaConfig {
  readonly enabled: boolean;
  readonly url: string;
  readonly tokenAlias: string;
}

export const DEFAULT_HA_CONFIG: HaConfig = {
  enabled: false,
  url: '',
  tokenAlias: 'ha_long_lived_token',
};

export class HomeAssistantService {
  private bridge: HomeAssistantBridge | null = null;

  constructor(private readonly deps: HaServiceDeps) {}

  /** Reads the saved config; a missing row means "not configured", not an error. */
  async readConfig(): Promise<HaConfig> {
    const raw = await this.deps.configStore.getValue('perception.home_assistant').catch(() => null);
    if (!raw || typeof raw !== 'object') return DEFAULT_HA_CONFIG;
    const record = raw as Record<string, unknown>;
    return {
      enabled: record['enabled'] === true,
      url: typeof record['url'] === 'string' ? record['url'] : '',
      tokenAlias:
        typeof record['tokenAlias'] === 'string' && record['tokenAlias']
          ? record['tokenAlias']
          : DEFAULT_HA_CONFIG.tokenAlias,
    };
  }

  /**
   * Saves the config and (re)starts the bridge.
   *
   * The token itself is never accepted here: the caller writes it to the vault
   * under an alias first, and this records only the alias. That keeps the config
   * row safe to read, log and back up.
   */
  async saveConfig(input: {
    enabled: boolean;
    url: string;
    tokenAlias: string;
    updatedBy: string;
  }): Promise<{ ok: boolean; status?: HaBridgeStatus; reason?: string }> {
    if (input.url) {
      const checked = validateHaUrl(input.url);
      if (!checked.ok) return { ok: false, reason: checked.reason };
    }
    if (input.enabled && !input.url) {
      return { ok: false, reason: '启用桥接需要填写 Home Assistant 地址' };
    }
    if (input.enabled && !this.deps.vaultCipher.readAll()[input.tokenAlias]) {
      return { ok: false, reason: `vault 中没有别名 ${input.tokenAlias}，请先录入令牌` };
    }

    await this.deps.configStore.patchConfig(
      'perception.home_assistant',
      { enabled: input.enabled, url: input.url, tokenAlias: input.tokenAlias },
      input.updatedBy,
    );

    this.stop();
    if (!input.enabled) return { ok: true };

    const started = await this.start({ enabled: true, url: input.url, tokenAlias: input.tokenAlias });
    return { ok: true, status: started };
  }

  /** Starts (or restarts) the bridge from an explicit config. */
  async start(config: HaConfig): Promise<HaBridgeStatus> {
    const checked = validateHaUrl(config.url);
    if (!checked.ok) throw new Error(checked.reason);

    this.bridge = new HomeAssistantBridge({
      url: checked.url,
      tokenAlias: config.tokenAlias,
      // Re-read every time: a re-issued token must take effect on the next
      // reconnect without a process restart.
      resolveToken: async (alias) => this.deps.vaultCipher.readAll()[alias] ?? null,
      onState: (event) => this.applyState(event),
      onAlert: (level, reason) => this.deps.onAlert(level, this.deps.scrubber.scrub(reason)),
      ...(this.deps.createSocket ? { createSocket: this.deps.createSocket } : {}),
      ...(this.deps.scheduleReconnect ? { scheduleReconnect: this.deps.scheduleReconnect } : {}),
    });
    await this.bridge.start();
    return this.bridge.status();
  }

  stop(): void {
    this.bridge?.stop();
    this.bridge = null;
    // Offline is the honest state for a bridge that is no longer listening;
    // leaving the last reading marked ONLINE would be a lie the panel repeats.
    void markHaEntitiesOffline(this.deps.pool).catch(() => undefined);
  }

  status(): HaBridgeStatus {
    return (
      this.bridge?.status() ?? {
        state: 'STOPPED',
        attempts: 0,
        entityCount: 0,
        lastEventAt: null,
        lastError: null,
      }
    );
  }

  /** The rows the perception panel shows; newest reading first. */
  async listEntities(): Promise<Array<Record<string, unknown>>> {
    return listHaEntities(this.deps.pool);
  }

  private async applyState(event: HaStateEvent): Promise<void> {
    await upsertHaEntityState(this.deps.pool, event);
  }

  /**
   * Decides whether one Home Assistant service call may run now.
   *
   * Returns a description rather than performing the HTTP call: that needs the
   * HA token, and this module does not hold it. The route that owns the action
   * performs the request with a token it resolves at call time.
   */
  async decideServiceCall(input: {
    domain: string;
    service: string;
    entityId: string;
    requestedBy: string;
  }): Promise<{ outcome: 'ALLOWED' | 'PARKED'; approvalId?: string; reason: string }> {
    const mode = String(
      await this.deps.configStore
        .getValue('global.autonomy_mode')
        .catch(() => 'FULL_OPEN_SANDBOX'),
    );
    if (!needsApproval(mode)) {
      return { outcome: 'ALLOWED', reason: `全开沙盒：直接执行 ${input.domain}.${input.service}` };
    }
    // `approval_id` is a uuid column, so the id must be a real uuid; the string
    // form chosen here used to be `ha-<time>-<rand>`, which Postgres rejects.
    const approvalId = randomUUID();
    await parkHaServiceCall(this.deps.pool, {
      approvalId,
      requestedBy: input.requestedBy,
      actionSummary: `Home Assistant 服务调用：${input.domain}.${input.service} → ${input.entityId}`,
      frozenArgs: {
        action: 'HA_SERVICE_CALL',
        domain: input.domain,
        service: input.service,
        entityId: input.entityId,
        autonomyMode: mode,
      },
    });
    return {
      outcome: 'PARKED',
      approvalId,
      reason: `${mode} 模式下服务调用需主人批准`,
    };
  }
}
