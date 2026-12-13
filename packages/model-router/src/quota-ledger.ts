import {
  type QuotaThresholdState,
  cfg,
} from '@ai-town/shared-types';
import type { Pool } from 'pg';
import {
  BurstCircuitBreaker,
  QuotaBlockedError,
  evaluateThresholdState,
  getOwnerDateString,
} from './burst-breaker.js';
import type {
  QuotaChargeContext,
  QuotaLedgerRecord,
  QuotaScopeType,
  QuotaThresholdEvent,
  TokenUsage,
} from './types.js';

export {
  BurstCircuitBreaker,
  QuotaBlockedError,
  evaluateThresholdState,
  getOwnerDateString,
};

export interface QuotaLedgerCallbacks {
  onYellowWarning?: (event: QuotaThresholdEvent) => void | Promise<void>;
  onSoftStop?: (event: QuotaThresholdEvent) => void | Promise<void>;
  onRedLock?: (event: QuotaThresholdEvent) => void | Promise<void>;
  onBurstTrip?: (info: { windowTotal: number; limitTokens: number }) => void | Promise<void>;
  onResumeTasks?: (info: {
    ledger: QuotaLedgerRecord;
    scopeType: QuotaScopeType;
    scopeId: string;
  }) => number | void | Promise<number | void>;
}

export interface QuotaLedgerServiceOptions extends QuotaLedgerCallbacks {
  pool: Pool;
  ownerTimezone?: string;
  burstLimitTokens?: number;
  burstWindowMs?: number;
  defaultZoneDailyLimit?: number;
  defaultSystemOverheadDailyLimit?: number;
  defaultReserveDailyLimit?: number;
}

function mapLedgerRow(row: Record<string, unknown>): QuotaLedgerRecord {
  return {
    ledger_date: String(row.ledger_date),
    scope_type: String(row.scope_type) as QuotaScopeType,
    scope_id: String(row.scope_id),
    virtual_limit_tokens: Number(row.virtual_limit_tokens),
    consumed_tokens: Number(row.consumed_tokens),
    prompt_tokens_sum: Number(row.prompt_tokens_sum),
    thinking_tokens_sum: Number(row.thinking_tokens_sum),
    output_tokens_sum: Number(row.output_tokens_sum),
    threshold_state: String(row.threshold_state) as QuotaThresholdState,
    manual_topup_tokens: Number(row.manual_topup_tokens),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at : new Date(String(row.updated_at)),
  };
}

export class QuotaLedgerService {
  readonly pool: Pool;
  readonly ownerTimezone: string;
  readonly burstBreaker: BurstCircuitBreaker;
  readonly defaultZoneDailyLimit: number;
  readonly defaultSystemOverheadDailyLimit: number;
  readonly defaultReserveDailyLimit: number;
  private readonly callbacks: QuotaLedgerCallbacks;

  constructor(options: QuotaLedgerServiceOptions) {
    this.pool = options.pool;
    this.ownerTimezone =
      options.ownerTimezone ?? cfg('global.owner_timezone');
    this.burstBreaker = new BurstCircuitBreaker({
      limitTokens: options.burstLimitTokens,
      windowMs: options.burstWindowMs,
    });
    this.defaultZoneDailyLimit = options.defaultZoneDailyLimit ?? 2_000_000;
    this.defaultSystemOverheadDailyLimit =
      options.defaultSystemOverheadDailyLimit ??
      cfg('quota.system_overhead_daily_tokens');
    this.defaultReserveDailyLimit = options.defaultReserveDailyLimit ?? 1_000_000;
    this.callbacks = {
      onYellowWarning: options.onYellowWarning,
      onSoftStop: options.onSoftStop,
      onRedLock: options.onRedLock,
      onBurstTrip: options.onBurstTrip,
      onResumeTasks: options.onResumeTasks,
    };
  }

  /**
   * Atomically increments quota_ledgers using owner timezone date and ON CONFLICT DO UPDATE.
   */
  async recordAtomicDelta(params: {
    scopeType: QuotaScopeType;
    scopeId: string;
    virtualLimitTokens: number;
    usage: TokenUsage;
    ownerTimezone?: string;
    now?: Date;
    taskId?: string;
    zoneId?: string;
  }): Promise<QuotaLedgerRecord> {
    const tz = params.ownerTimezone ?? this.ownerTimezone;
    const ledgerDate = getOwnerDateString(tz, params.now);
    const totalDelta = Math.max(0, Math.round(params.usage.totalTokens));
    const promptDelta = Math.max(0, Math.round(params.usage.promptTokens));
    const thinkingDelta = Math.max(0, Math.round(params.usage.thinkingTokens));
    const outputDelta = Math.max(0, Math.round(params.usage.completionTokens));
    const limit = Math.max(1, Math.round(params.virtualLimitTokens));
    const initialState = evaluateThresholdState(params.scopeType, totalDelta, limit);
    const overLimitState: QuotaThresholdState =
      params.scopeType === 'ENDPOINT' || params.scopeType === 'MAYOR_RESERVE_POOL'
        ? 'RED_LOCKED'
        : 'ORANGE_SOFT_STOP';

    const existingRes = await this.pool.query(
      `SELECT threshold_state FROM quota_ledgers WHERE ledger_date = $1::date AND scope_type = $2 AND scope_id = $3`,
      [ledgerDate, params.scopeType, params.scopeId],
    );
    const previousState =
      existingRes.rows[0]?.threshold_state != null
        ? (String(existingRes.rows[0].threshold_state) as QuotaThresholdState)
        : null;

    const sql = `
      INSERT INTO quota_ledgers (
        ledger_date, scope_type, scope_id, virtual_limit_tokens,
        consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
        threshold_state, manual_topup_tokens, updated_at
      )
      VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, 0, NOW())
      ON CONFLICT (ledger_date, scope_type, scope_id)
      DO UPDATE SET
        virtual_limit_tokens = GREATEST(quota_ledgers.virtual_limit_tokens, EXCLUDED.virtual_limit_tokens),
        consumed_tokens = quota_ledgers.consumed_tokens + EXCLUDED.consumed_tokens,
        prompt_tokens_sum = quota_ledgers.prompt_tokens_sum + EXCLUDED.prompt_tokens_sum,
        thinking_tokens_sum = quota_ledgers.thinking_tokens_sum + EXCLUDED.thinking_tokens_sum,
        output_tokens_sum = quota_ledgers.output_tokens_sum + EXCLUDED.output_tokens_sum,
        threshold_state = CASE
          WHEN (quota_ledgers.consumed_tokens + EXCLUDED.consumed_tokens) >=
               GREATEST(1, GREATEST(quota_ledgers.virtual_limit_tokens, EXCLUDED.virtual_limit_tokens) + quota_ledgers.manual_topup_tokens)
            THEN $10
          WHEN (quota_ledgers.consumed_tokens + EXCLUDED.consumed_tokens)::numeric /
               GREATEST(1, GREATEST(quota_ledgers.virtual_limit_tokens, EXCLUDED.virtual_limit_tokens) + quota_ledgers.manual_topup_tokens) >= 0.75
            THEN 'YELLOW'
          ELSE 'GREEN'
        END,
        updated_at = NOW()
      RETURNING
        ledger_date::text AS ledger_date,
        scope_type, scope_id, virtual_limit_tokens,
        consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
        threshold_state, manual_topup_tokens, updated_at
    `;

    const res = await this.pool.query(sql, [
      ledgerDate,
      params.scopeType,
      params.scopeId,
      limit,
      totalDelta,
      promptDelta,
      thinkingDelta,
      outputDelta,
      initialState,
      overLimitState,
    ]);
    const ledger = mapLedgerRow(res.rows[0] as Record<string, unknown>);
    await this.dispatchThresholdCallbacks({
      ledger,
      previousState,
      taskId: params.taskId,
      zoneId: params.zoneId,
    });
    return ledger;
  }

  private async dispatchThresholdCallbacks(params: {
    ledger: QuotaLedgerRecord;
    previousState: QuotaThresholdState | null;
    taskId?: string;
    zoneId?: string;
  }): Promise<void> {
    const effLimit = Math.max(
      1,
      params.ledger.virtual_limit_tokens + params.ledger.manual_topup_tokens,
    );
    const ratio = params.ledger.consumed_tokens / effLimit;
    const evt: QuotaThresholdEvent = {
      ledger: params.ledger,
      previousState: params.previousState,
      ratio,
      taskId: params.taskId,
      zoneId: params.zoneId,
    };
    const nextState = params.ledger.threshold_state;
    if (nextState === 'YELLOW' && params.previousState !== 'YELLOW') {
      await this.callbacks.onYellowWarning?.(evt);
    } else if (nextState === 'ORANGE_SOFT_STOP') {
      await this.callbacks.onSoftStop?.(evt);
    } else if (nextState === 'RED_LOCKED') {
      await this.callbacks.onRedLock?.(evt);
    }
  }

  async getLedger(
    scopeType: QuotaScopeType,
    scopeId: string,
    ownerTimezone?: string,
    now?: Date,
  ): Promise<QuotaLedgerRecord | null> {
    const ledgerDate = getOwnerDateString(ownerTimezone ?? this.ownerTimezone, now);
    const res = await this.pool.query(
      `SELECT ledger_date::text AS ledger_date, scope_type, scope_id, virtual_limit_tokens,
              consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
              threshold_state, manual_topup_tokens, updated_at
       FROM quota_ledgers
       WHERE ledger_date = $1::date AND scope_type = $2 AND scope_id = $3`,
      [ledgerDate, scopeType, scopeId],
    );
    if (!res.rows[0]) return null;
    return mapLedgerRow(res.rows[0] as Record<string, unknown>);
  }

  async isEndpointRedLocked(endpointId: string, ownerTimezone?: string): Promise<boolean> {
    const ledger = await this.getLedger('ENDPOINT', endpointId, ownerTimezone);
    return ledger?.threshold_state === 'RED_LOCKED';
  }

  /**
   * Takes an in-flight reservation for one request.
   *
   * Returns a token that `releaseReservation` needs. The UPDATE is conditional, so
   * the row only grows while `consumed + reserved + requested` still fits the
   * effective ceiling — the database decides who gets in, which is the only way
   * concurrent requests cannot all pass the same stale read.
   */
  async reserve(params: {
    scopeType: QuotaScopeType;
    scopeId: string;
    estimatedTokens: number;
    ownerTimezone?: string;
    now?: Date;
  }): Promise<{ ok: true; reservationId: string } | { ok: false; reason: string }> {
    const tz = params.ownerTimezone ?? this.ownerTimezone;
    const ledgerDate = getOwnerDateString(tz, params.now);
    const want = Math.max(0, Math.round(params.estimatedTokens));
    if (want === 0) return { ok: true, reservationId: 'zero' };

    const res = await this.pool.query(
      `UPDATE quota_ledgers
          SET reserved_tokens = reserved_tokens + $4,
              updated_at = NOW()
        WHERE ledger_date = $1::date
          AND scope_type = $2
          AND scope_id = $3
          AND consumed_tokens + reserved_tokens + $4
              <= virtual_limit_tokens + manual_topup_tokens
        RETURNING ledger_date::text AS d`,
      [ledgerDate, params.scopeType, params.scopeId, want],
    );
    if ((res.rowCount ?? 0) === 0) {
      return { ok: false, reason: `${params.scopeType}:${params.scopeId} cannot reserve ${String(want)} tokens` };
    }
    return { ok: true, reservationId: `${ledgerDate}|${params.scopeType}|${params.scopeId}|${String(want)}` };
  }

  /**
   * Releases a reservation without charging it.
   *
   * Used when the call failed before anything was billed. `amount` defaults to the
   * whole reservation; settlement passes the unused remainder instead.
   */
  async releaseReservation(params: {
    scopeType: QuotaScopeType;
    scopeId: string;
    amount: number;
    ownerTimezone?: string;
    now?: Date;
  }): Promise<void> {
    const tz = params.ownerTimezone ?? this.ownerTimezone;
    const ledgerDate = getOwnerDateString(tz, params.now);
    const amount = Math.max(0, Math.round(params.amount));
    if (amount === 0) return;
    await this.pool.query(
      `UPDATE quota_ledgers
          SET reserved_tokens = GREATEST(0, reserved_tokens - $4),
              updated_at = NOW()
        WHERE ledger_date = $1::date AND scope_type = $2 AND scope_id = $3`,
      [ledgerDate, params.scopeType, params.scopeId, amount],
    );
  }

  async checkPreFlight(context?: QuotaChargeContext): Promise<{
    yellowActive: boolean;
  }> {
    if (this.burstBreaker.isTripped()) {
      throw new QuotaBlockedError(
        'BURST_CIRCUIT_BREAKER',
        `5-minute burst circuit breaker tripped (limit=${this.burstBreaker.limitTokens})`,
      );
    }
    const tz = context?.ownerTimezone ?? this.ownerTimezone;
    let yellowActive = false;

    if (context?.isSystemOverhead) {
      const sys = await this.getLedger('SYSTEM_OVERHEAD', 'SYSTEM_OVERHEAD', tz);
      if (sys?.threshold_state === 'ORANGE_SOFT_STOP' || sys?.threshold_state === 'RED_LOCKED') {
        throw new QuotaBlockedError(
          'ORANGE_SOFT_STOP',
          'SYSTEM_OVERHEAD daily budget exhausted',
          'SYSTEM_OVERHEAD',
          'SYSTEM_OVERHEAD',
        );
      }
      if (sys?.threshold_state === 'YELLOW') yellowActive = true;
    } else if (context?.zoneId) {
      const zoneLedger = await this.getLedger('ZONE', context.zoneId, tz);
      if (
        zoneLedger?.threshold_state === 'ORANGE_SOFT_STOP' ||
        zoneLedger?.threshold_state === 'RED_LOCKED'
      ) {
        throw new QuotaBlockedError(
          'ORANGE_SOFT_STOP',
          `Zone ${context.zoneId} reached 100% daily quota (ORANGE_SOFT_STOP)`,
          'ZONE',
          context.zoneId,
        );
      }
      if (zoneLedger?.threshold_state === 'YELLOW') yellowActive = true;
    }

    // A campaign's budget is checked after the zone's: whichever is tighter wins,
    // and the campaign ledger is what bounds a decree that spans many zones.
    if (context?.campaignId) {
      const campaignLedger = await this.getLedger('CAMPAIGN', context.campaignId, tz);
      if (
        campaignLedger?.threshold_state === 'ORANGE_SOFT_STOP' ||
        campaignLedger?.threshold_state === 'RED_LOCKED'
      ) {
        throw new QuotaBlockedError(
          'ORANGE_SOFT_STOP',
          `Campaign ${context.campaignId} reached 100% of its daily budget`,
          'CAMPAIGN',
          context.campaignId,
        );
      }
      if (campaignLedger?.threshold_state === 'YELLOW') yellowActive = true;
    }

    return { yellowActive };
  }

  /**
   * Bills endpoint ledger and either SYSTEM_OVERHEAD (independent budget) or ZONE ledger,
   * then updates the 5-minute BurstCircuitBreaker.
   */
  async recordUsage(params: {
    endpointId: string;
    endpointDailyQuota: number;
    usage: TokenUsage;
    context?: QuotaChargeContext;
    now?: Date;
  }): Promise<{
    endpointLedger: QuotaLedgerRecord;
    scopeLedger: QuotaLedgerRecord | null;
    burstTripped: boolean;
  }> {
    const tz = params.context?.ownerTimezone ?? this.ownerTimezone;
    const now = params.now ?? new Date();

    const endpointLedger = await this.recordAtomicDelta({
      scopeType: 'ENDPOINT',
      scopeId: params.endpointId,
      virtualLimitTokens: params.endpointDailyQuota,
      usage: params.usage,
      ownerTimezone: tz,
      now,
      taskId: params.context?.taskId,
      zoneId: params.context?.zoneId,
    });

    let scopeLedger: QuotaLedgerRecord | null = null;
    if (params.context?.isSystemOverhead) {
      scopeLedger = await this.recordAtomicDelta({
        scopeType: 'SYSTEM_OVERHEAD',
        scopeId: 'SYSTEM_OVERHEAD',
        virtualLimitTokens:
          params.context.systemOverheadDailyLimit ?? this.defaultSystemOverheadDailyLimit,
        usage: params.usage,
        ownerTimezone: tz,
        now,
        taskId: params.context.taskId,
        zoneId: params.context.zoneId,
      });
    } else if (params.context?.zoneId) {
      scopeLedger = await this.recordAtomicDelta({
        scopeType: 'ZONE',
        scopeId: params.context.zoneId,
        virtualLimitTokens: params.context.zoneDailyLimit ?? this.defaultZoneDailyLimit,
        usage: params.usage,
        ownerTimezone: tz,
        now,
        taskId: params.context.taskId,
        zoneId: params.context.zoneId,
      });
    }

    // Campaign spend is billed in addition to the zone: the zone ledger answers
    // "is this zone over its day", the campaign ledger answers "is this decree
    // over its day", and a campaign crosses zones.
    if (params.context?.campaignId && params.context.campaignDailyLimit !== undefined) {
      await this.recordAtomicDelta({
        scopeType: 'CAMPAIGN',
        scopeId: params.context.campaignId,
        virtualLimitTokens: params.context.campaignDailyLimit,
        usage: params.usage,
        ownerTimezone: tz,
        now,
        taskId: params.context.taskId,
        zoneId: params.context.zoneId,
      });
    }

    const burstRes = this.burstBreaker.record(params.usage.totalTokens, now.getTime());
    if (burstRes.newlyTripped) {
      await this.callbacks.onBurstTrip?.({
        windowTotal: burstRes.windowTotal,
        limitTokens: this.burstBreaker.limitTokens,
      });
    }

    return {
      endpointLedger,
      scopeLedger,
      burstTripped: burstRes.tripped,
    };
  }

  /**
   * Seeds the mayor's reserve pool for the current owner-timezone day.
   *
   * The pool's daily ceiling is `quota.mayor_daily_reserve_ratio` of the town's
   * total endpoint budget. Run before a manager is told to draw on the reserve;
   * idempotent, and never lowers a limit that a manual top-up already raised.
   */
  async ensureReservePool(params: {
    readonly ratio?: number;
    readonly ownerTimezone?: string;
    readonly now?: Date;
  } = {}): Promise<{ ledgerDate: string; reserveLimitTokens: number }> {
    const tz = params.ownerTimezone ?? this.ownerTimezone;
    const ledgerDate = getOwnerDateString(tz, params.now);
    const ratio = params.ratio ?? cfg('quota.mayor_daily_reserve_ratio');

    const totals = await this.pool.query<{ town_total: string | number | null }>(
      'SELECT COALESCE(SUM(daily_virtual_quota), 0) AS town_total FROM api_endpoints WHERE enabled = TRUE',
    );
    const townTotal = Number(totals.rows[0]?.town_total ?? 0);
    const reserveLimit = Math.max(0, Math.floor(townTotal * ratio));

    // GREATEST keeps an earlier manual top-up from being reduced; a zero town
    // total leaves whatever the table already holds untouched.
    if (reserveLimit > 0) {
      await this.pool.query(
        `INSERT INTO quota_ledgers (
           ledger_date, scope_type, scope_id, virtual_limit_tokens,
           consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
           threshold_state, manual_topup_tokens, updated_at
         ) VALUES ($1::date, 'MAYOR_RESERVE_POOL', 'MAYOR_RESERVE_POOL', $2, 0, 0, 0, 0, 'GREEN', 0, NOW())
         ON CONFLICT (ledger_date, scope_type, scope_id)
         DO UPDATE SET
           virtual_limit_tokens = GREATEST(quota_ledgers.virtual_limit_tokens, EXCLUDED.virtual_limit_tokens),
           updated_at = NOW()`,
        [ledgerDate, reserveLimit],
      );
    }

    return { ledgerDate, reserveLimitTokens: reserveLimit };
  }

  /**
   * Top-up (or reset) a quota ledger and trigger resume callback for SUSPENDED_QUOTA tasks.
   */
  async topupAndTriggerResume(params: {
    scopeType: QuotaScopeType;
    scopeId: string;
    topupTokens?: number;
    resetConsumed?: boolean;
    virtualLimitTokens?: number;
    ownerTimezone?: string;
    now?: Date;
    onResume?: QuotaLedgerCallbacks['onResumeTasks'];
  }): Promise<{ ledger: QuotaLedgerRecord; resumedCount: number }> {
    const ledgerDate = getOwnerDateString(
      params.ownerTimezone ?? this.ownerTimezone,
      params.now,
    );
    const topup = Math.max(0, Math.round(params.topupTokens ?? 0));
    const defaultLimit =
      params.virtualLimitTokens ??
      (params.scopeType === 'SYSTEM_OVERHEAD'
        ? this.defaultSystemOverheadDailyLimit
        : params.scopeType === 'MAYOR_RESERVE_POOL'
          ? this.defaultReserveDailyLimit
          : this.defaultZoneDailyLimit);
    const overLimitState: QuotaThresholdState =
      params.scopeType === 'ENDPOINT' || params.scopeType === 'MAYOR_RESERVE_POOL'
        ? 'RED_LOCKED'
        : 'ORANGE_SOFT_STOP';

    const sql = `
      INSERT INTO quota_ledgers (
        ledger_date, scope_type, scope_id, virtual_limit_tokens,
        consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
        threshold_state, manual_topup_tokens, updated_at
      )
      VALUES ($1::date, $2, $3, $4, 0, 0, 0, 0, 'GREEN', $5, NOW())
      ON CONFLICT (ledger_date, scope_type, scope_id)
      DO UPDATE SET
        manual_topup_tokens = CASE WHEN $6 THEN 0 ELSE quota_ledgers.manual_topup_tokens + EXCLUDED.manual_topup_tokens END,
        consumed_tokens = CASE WHEN $6 THEN 0 ELSE quota_ledgers.consumed_tokens END,
        threshold_state = CASE
          WHEN (CASE WHEN $6 THEN 0 ELSE quota_ledgers.consumed_tokens END) >=
               GREATEST(1, quota_ledgers.virtual_limit_tokens + (CASE WHEN $6 THEN 0 ELSE quota_ledgers.manual_topup_tokens + EXCLUDED.manual_topup_tokens END))
            THEN $7
          WHEN (CASE WHEN $6 THEN 0 ELSE quota_ledgers.consumed_tokens END)::numeric /
               GREATEST(1, quota_ledgers.virtual_limit_tokens + (CASE WHEN $6 THEN 0 ELSE quota_ledgers.manual_topup_tokens + EXCLUDED.manual_topup_tokens END)) >= 0.75
            THEN 'YELLOW'
          ELSE 'GREEN'
        END,
        updated_at = NOW()
      RETURNING
        ledger_date::text AS ledger_date,
        scope_type, scope_id, virtual_limit_tokens,
        consumed_tokens, prompt_tokens_sum, thinking_tokens_sum, output_tokens_sum,
        threshold_state, manual_topup_tokens, updated_at
    `;

    const res = await this.pool.query(sql, [
      ledgerDate,
      params.scopeType,
      params.scopeId,
      Math.max(1, defaultLimit),
      topup,
      Boolean(params.resetConsumed),
      overLimitState,
    ]);
    const ledger = mapLedgerRow(res.rows[0] as Record<string, unknown>);
    const resumeHandler = params.onResume ?? this.callbacks.onResumeTasks;
    const resumed = await resumeHandler?.({
      ledger,
      scopeType: params.scopeType,
      scopeId: params.scopeId,
    });
    return {
      ledger,
      resumedCount: typeof resumed === 'number' ? resumed : 0,
    };
  }
}
