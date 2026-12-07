import { SYSTEM_CONFIG_DEFAULTS, type QuotaThresholdState } from '@ai-town/shared-types';
import type { QuotaScopeType } from './types.js';

export class QuotaBlockedError extends Error {
  readonly reason: 'BURST_CIRCUIT_BREAKER' | 'ORANGE_SOFT_STOP' | 'RED_LOCKED';
  readonly scopeType?: QuotaScopeType;
  readonly scopeId?: string;

  constructor(
    reason: 'BURST_CIRCUIT_BREAKER' | 'ORANGE_SOFT_STOP' | 'RED_LOCKED',
    message: string,
    scopeType?: QuotaScopeType,
    scopeId?: string,
  ) {
    super(message);
    this.name = 'QuotaBlockedError';
    this.reason = reason;
    this.scopeType = scopeType;
    this.scopeId = scopeId;
  }
}

export function getOwnerDateString(
  timeZone: string = SYSTEM_CONFIG_DEFAULTS['global.owner_timezone'],
  now: Date = new Date(),
): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function evaluateThresholdState(
  scopeType: QuotaScopeType,
  consumedTokens: number,
  effectiveLimitTokens: number,
): QuotaThresholdState {
  const limit = Math.max(1, effectiveLimitTokens);
  const ratio = consumedTokens / limit;
  if (ratio >= SYSTEM_CONFIG_DEFAULTS['quota.orange_soft_stop_ratio']) {
    return scopeType === 'ENDPOINT' || scopeType === 'MAYOR_RESERVE_POOL'
      ? 'RED_LOCKED'
      : 'ORANGE_SOFT_STOP';
  }
  if (ratio >= SYSTEM_CONFIG_DEFAULTS['quota.yellow_warning_ratio']) {
    return 'YELLOW';
  }
  return 'GREEN';
}

interface BurstEntry {
  timestampMs: number;
  tokens: number;
}

/**
 * 5-minute sliding window global spend rate circuit breaker (default 1,500,000 tokens).
 */
export class BurstCircuitBreaker {
  readonly windowMs: number;
  readonly limitTokens: number;
  private entries: BurstEntry[] = [];
  private tripped = false;

  constructor(options?: { windowMs?: number; limitTokens?: number }) {
    this.windowMs = options?.windowMs ?? 5 * 60 * 1000;
    this.limitTokens =
      options?.limitTokens ?? SYSTEM_CONFIG_DEFAULTS['quota.burst_5min_limit_tokens'];
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    if (this.entries.length === 0) return;
    let firstValid = 0;
    while (firstValid < this.entries.length && this.entries[firstValid]!.timestampMs < cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.entries = this.entries.slice(firstValid);
    }
  }

  record(
    tokens: number,
    nowMs: number = Date.now(),
  ): {
    windowTotal: number;
    tripped: boolean;
    newlyTripped: boolean;
  } {
    if (tokens > 0) {
      this.entries.push({ timestampMs: nowMs, tokens });
    }
    this.prune(nowMs);
    const windowTotal = this.getWindowUsage(nowMs);
    const wasTripped = this.tripped;
    if (windowTotal > this.limitTokens) {
      this.tripped = true;
    }
    return {
      windowTotal,
      tripped: this.tripped,
      newlyTripped: !wasTripped && this.tripped,
    };
  }

  getWindowUsage(nowMs: number = Date.now()): number {
    this.prune(nowMs);
    let sum = 0;
    for (const e of this.entries) {
      sum += e.tokens;
    }
    return sum;
  }

  isTripped(nowMs: number = Date.now()): boolean {
    this.prune(nowMs);
    return this.tripped;
  }

  reset(): void {
    this.entries = [];
    this.tripped = false;
  }
}
