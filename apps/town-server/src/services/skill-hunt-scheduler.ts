/**
 * Periodic skill-hunt scheduler for `zone.skill_hub`.
 *
 * The hunt itself is intentionally conservative: it validates and indexes skills
 * it is given, and it refuses anything the poison gate flags. Source discovery
 * (cloning remote repos) is deliberately out of scope here — it needs network
 * egress policy and credential handling, and must not be smuggled into a timer.
 */
import type { Pool } from 'pg';
import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { SkillSecurityScanner } from '@ai-town/vault-security';
import type { TownWebSocketHub } from '../ws/town-hub.js';

export interface SkillCandidate {
  skillId: string;
  displayName: string;
  domainCategory: string;
  briefTriggerDesc: string;
  fullSkillMarkdown: string;
  sourceRepoUrl?: string;
  upstreamCommitSha?: string;
}

export interface SkillHuntDeps {
  pool: Pool;
  wsHub: TownWebSocketHub;
  scanner: SkillSecurityScanner;
  /** Cron expression; defaults to the 12-hour spec schedule. */
  cronExpr?: string;
  ownerTimezone?: string;
  /** Supplies candidates for one hunt. Returning [] is a valid no-op. */
  discover: () => Promise<SkillCandidate[]>;
  /** Injected for tests so the scheduler is deterministic. */
  now?: () => Date;
}

const DEFAULT_CRON = '0 */12 * * *';

export class SkillHuntScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private huntInFlight = false;
  private lastRunAt: Date | null = null;
  private nextRunAt: Date | null = null;
  private lastSummary: { indexed: number; rejected: number; skipped: number } | null = null;

  constructor(private readonly deps: SkillHuntDeps) {}

  status(): {
    running: boolean;
    lastRunAt: string | null;
    nextRunAt: string | null;
    lastSummary: { indexed: number; rejected: number; skipped: number } | null;
  } {
    return {
      running: this.running,
      lastRunAt: this.lastRunAt?.toISOString() ?? null,
      nextRunAt: this.nextRunAt?.toISOString() ?? null,
      lastSummary: this.lastSummary,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
  }

  /** Run one hunt immediately; used by the trigger-now route and tests. */
  async huntNow(): Promise<{ indexed: number; rejected: number; skipped: number }> {
    if (this.huntInFlight) {
      // A hunt is already running; report the previous summary rather than stacking.
      return this.lastSummary ?? { indexed: 0, rejected: 0, skipped: 0 };
    }
    this.huntInFlight = true;
    const summary = { indexed: 0, rejected: 0, skipped: 0 };

    try {
      const candidates = await this.deps.discover();
      for (const candidate of candidates) {
        const scan = this.deps.scanner.scan(candidate.fullSkillMarkdown);
        const state =
          scan.severity === 'CLEAN'
            ? 'VERIFIED_SAFE'
            : scan.severity === 'MALICIOUS'
              ? 'REJECTED_MALICIOUS'
              : 'QUARANTINED';

        // Only verified-safe skills are indexed for agents to borrow.
        if (state !== 'VERIFIED_SAFE') {
          summary.rejected += 1;
        } else {
          summary.indexed += 1;
        }

        await this.deps.pool.query(
          `INSERT INTO skills_arsenal
             (skill_id, display_name, domain_category, brief_trigger_desc,
              full_skill_markdown, source_repo_url, upstream_commit_sha,
              security_scan_state, security_report_json, last_synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb, NOW())
           ON CONFLICT (skill_id) DO UPDATE
             SET prev_skill_markdown = skills_arsenal.full_skill_markdown,
                 full_skill_markdown = EXCLUDED.full_skill_markdown,
                 security_scan_state = EXCLUDED.security_scan_state,
                 security_report_json = EXCLUDED.security_report_json,
                 last_synced_at = NOW()`,
          [
            candidate.skillId,
            candidate.displayName,
            candidate.domainCategory,
            candidate.briefTriggerDesc,
            scan.sanitizedText,
            candidate.sourceRepoUrl ?? null,
            candidate.upstreamCommitSha ?? null,
            state,
            JSON.stringify({ severity: scan.severity, flags: scan.flags, source: 'auto_hunt' }),
          ],
        );
      }

      this.lastRunAt = this.now();
      this.lastSummary = summary;
      this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
        zoneId: 'zone.skill_hub',
        lifecycleState: 'IDLE',
        huntSummary: summary,
      });
      return summary;
    } catch (err) {
      // A failed hunt must not kill the timer; surface it and try again later.
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'skill hunt failed',
      });
      summary.skipped += 1;
      return summary;
    } finally {
      this.huntInFlight = false;
    }
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private scheduleNext(): void {
    if (!this.running) return;
    const cronExpr = this.deps.cronExpr ?? DEFAULT_CRON;
    // Signature: nextCronRunAfter(cronExpr, timeZone, afterDate?)
    const next = nextCronRunAfter(
      cronExpr,
      this.deps.ownerTimezone ?? 'Asia/Shanghai',
      this.now(),
    );
    this.nextRunAt = next;
    const delayMs = Math.max(1000, next.getTime() - this.now().getTime());

    this.timer = setTimeout(() => {
      void this.huntNow().finally(() => this.scheduleNext());
    }, delayMs);
    // Do not keep the process alive purely for the timer.
    this.timer.unref?.();
  }
}
