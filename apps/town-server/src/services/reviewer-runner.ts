/**
 * Reviewer runner: closes the `VERIFY_PENDING` loop with a real HMAC inspection.
 *
 * Without this, a task with a reviewer sat in VERIFY_PENDING forever: the
 * executor set the status, but nothing consumed it. That is the "VERIFY_PENDING
 * 卡死" the spec calls out.
 *
 * Flow, all real:
 *   1. READ the workspace in the INSPECTION plane (never ACTION)
 *   2. SIGN a probe through the gateway, getting `evid_<ts>_<hmac>`
 *   3. ask the reviewer model for a verdict, given the objective and the evidence
 *   4. apply it through `approveOrRejectTaskTx`, which re-verifies the HMAC
 *
 * Step 4 re-verifying is the point: this module cannot approve anything it did
 * not actually inspect.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { cfg } from '@ai-town/shared-types';
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import { releaseAgent } from './task-executor-repo.js';
import { readZoneProbeDeclarations, type ZoneProbeDeclaration } from './zone-probe-declarations.js';
import { runZoneProbes } from './zone-probe-runner.js';
import { recordTaskSettlementV72 } from './v72-engine-hooks.js';

/**
 * Phrases that mean the worker itself said the task did not succeed.
 *
 * Matched against the summary, not against the objective: a task *about* fixing
 * blocked behaviour must not trip its own review. The list is deliberately literal —
 * these are the forms the workers actually emit, taken from the live checkpoints.
 */
const BLOCKED_SIGNAL =
  /(状态[:：]\s*BLOCKED|状态[:：]\s*FAILED|未能修复|未宣称修复|无法修复|无法执行|无法安全执行|未进行任何操作|未做任何操作|缺少[^。\n]{0,20}无法|未完成|不能完成|无法完成|失败[:：]|未通过|NOT[- ]?FIXED|STILL[- ]?BROKEN|BLOCKED)/i;

/** True when the summary says, in the worker's own words, that it did not finish. */
export function summaryReportsBlocked(evidence: string): boolean {
  const at = evidence.indexOf('summary=');
  if (at < 0) return false;
  const summary = evidence.slice(at, evidence.indexOf('\n', at) < 0 ? undefined : evidence.indexOf('\n', at));
  return BLOCKED_SIGNAL.test(summary);
}

export interface ReviewerRunnerDeps {
  pool: Pool;
  hmacSecret: string;
  maxManagerReworks: number;
  gateway: {
    recordInspectionProbe(input: {
      taskId: string;
      reviewerAgentId: string;
      zoneId: string;
      stepSeq: number;
      probeType: 'inspect_workspace_diff' | 'inspect_state_probe' | 'inspect_terminal_tail';
    }): Promise<{ evidenceRef: string; ts: number }>;
    approveOrRejectTask(input: {
      taskId: string;
      reviewerAgentId: string;
      verdict: 'APPROVE' | 'REJECT';
      evidenceRef: string;
      feedback?: string;
    }): Promise<{ status: string; reworkCount: number; circuitBreakerTriggered: boolean }>;
  };
  modelRouter: {
    chatCompletion(input: Record<string, unknown>): Promise<{
      message: { content: string | null };
      usage: { totalTokens: number };
    }>;
  };
  scrubber: { scrub(input: string): string };
  wsHub: {
    publishVisual(type: string, payload: Record<string, unknown>): void;
    publishWork?(type: string, payload: Record<string, unknown>): void;
    pushCyberPulse(payload: Record<string, unknown>): void;
  };
  /** Ingest a rework reason as a sanitized playbook (chain feed). */
  ingestPlaybook?: (input: {
    zoneId: string;
    whenScenario: string;
    pitfallWarning: string;
    provenSolution: string;
    confidenceScore: number;
  }) => Promise<unknown>;
  /** Escalate when rework hits the cap. */
  selfHeal?: (taskId: string) => Promise<unknown>;
  /**
   * Sends a rejected task back to its worker.
   *
   * A rejection used to leave the task in REJECTED_REWORK — a status no code
   * reads — and the worker parked in VERIFY_PENDING. The first rework was
   * therefore the last: the task never ran again.
   */
  requeueForRework?: (input: {
    taskId: string;
    zoneId: string;
    agentId: string;
  }) => Promise<void>;
  /**
   * H1 结单 0 等待晋升 (spec 4.2): if this task was a horizon's H1, the staged H2
   * takes over the moment the task closes. Optional so a host without horizons
   * runs unchanged.
   */
  promoteHorizon?: (taskId: string) => Promise<unknown>;
  /** Zone packages root, so a zone's own inspection probes can be read. */
  readonly dataDir?: string;
}

interface ReviewTaskRow {
  task_id: string;
  title: string;
  target_zone_id: string;
  reviewer_agent_id: string | null;
  status: string;
  objective_spec: Record<string, unknown>;
  rework_count: number;
  tokens_consumed: string | number;
}

export interface ReviewOutcome {
  readonly taskId: string;
  /**
   * `UNDECIDED` is "the reviewer could not inspect", which is not a judgement.
   *
   * It keeps the task in VERIFY_PENDING for a later attempt (or a human) and is the
   * reason neither a throttle nor an empty answer spends one of the three reworks.
   */
  readonly verdict: 'APPROVE' | 'REJECT' | 'SKIPPED' | 'UNDECIDED';
  readonly status: string;
  readonly reason: string;
}

export class ReviewerRunner {
  constructor(private readonly deps: ReviewerRunnerDeps) {}

  async runReview(taskId: string): Promise<ReviewOutcome> {
    const taskRes = await this.deps.pool.query<ReviewTaskRow>(
      `SELECT task_id, title, target_zone_id, reviewer_agent_id, status,
              objective_spec, rework_count, tokens_consumed
         FROM tasks WHERE task_id = $1`,
      [taskId],
    );
    const task = taskRes.rows[0];
    if (!task) {
      return { taskId, verdict: 'SKIPPED', status: 'MISSING', reason: 'task not found' };
    }
    // Idempotency: a re-delivered REVIEW_REQUEST must not double-decide.
    if (task.status !== 'VERIFY_PENDING') {
      return {
        taskId,
        verdict: 'SKIPPED',
        status: task.status,
        reason: `not awaiting review (status=${task.status})`,
      };
    }

    const reviewerId = task.reviewer_agent_id ?? 'mayor';

    // The reviewer must exist and be able to pass the RBAC plane check.
    const reviewerRes = await this.deps.pool.query<{ role: string }>(
      `SELECT role FROM agents WHERE agent_id = $1`,
      [reviewerId],
    );
    if (reviewerRes.rows.length === 0) {
      /*
       * A missing reviewer parks the task, it does not finish it (F03).
       *
       * `closeWithoutReviewer` marked the row COMPLETED, so a task nobody ever
       * inspected was recorded as passed — exactly the "缺人也能结案" the handoff
       * forbids. The task stays VERIFY_PENDING with the reason on it, the agent is
       * released so the zone is not blocked, and the owner is told who to appoint.
       */
      await this.parkWithoutReviewer(taskId, `reviewer ${reviewerId} not found`);
      return {
        taskId,
        verdict: 'SKIPPED',
        status: 'VERIFY_PENDING',
        reason: `reviewer ${reviewerId} missing; task parked awaiting a reviewer`,
      };
    }

    // ---- 1) real inspection probe, signed by the gateway ------------------
    let evidenceRef: string;
    try {
      const probe = await this.deps.gateway.recordInspectionProbe({
        taskId,
        reviewerAgentId: reviewerId,
        zoneId: task.target_zone_id,
        stepSeq: Number(task.rework_count ?? 0),
        probeType: 'inspect_workspace_diff',
      });
      evidenceRef = probe.evidenceRef;

      // Cyan inspection orb: this is a real probe, not decoration.
      this.deps.wsHub.publishVisual('ENERGY_ORB_FIRED', {
        orbType: 'INSPECTION',
        // The inspector travels from its own zone to the work; using the target zone
        // as both ends made the bezier zero-length, so the orb never moved.
        fromZoneId: 'zone.citadel',
        toZoneId: task.target_zone_id,
        label: `evidence ${evidenceRef.slice(0, 24)}`,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // A probe failure is not a rejection: the reviewer could not inspect.
      /*
       * Record why the task is still waiting, or the VERIFY_PENDING row is a silent
       * dead end: assigning a reviewer without INSPECTION rights (measured: CURATOR
       * on zone.citadel) left the task parked with nothing on it to read.
       */
      const scrubbed = this.deps.scrubber.scrub(reason).slice(0, 300);
      await this.deps.pool
        .query(
          `UPDATE tasks SET block_reason = $2 WHERE task_id = $1 AND status = 'VERIFY_PENDING'`,
          [taskId, `REVIEW_PROBE_DENIED: ${scrubbed}`],
        )
        .catch(() => undefined);
      this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
        agentId: reviewerId,
        lifecycleState: 'IDLE',
        note: `probe failed: ${this.deps.scrubber.scrub(reason).slice(0, 120)}`,
      });
      this.deps.wsHub.publishVisual('REVIEW_BLOCKED', {
        taskId,
        reviewerId,
        zoneId: task.target_zone_id,
        reason: scrubbed.slice(0, 200),
      });
      return { taskId, verdict: 'SKIPPED', status: task.status, reason: `probe failed: ${reason}` };
    }

    // ---- 2) gather actual evidence text ----------------------------------
    const evidence = await this.collectEvidence(task);

    // ---- 3) reviewer model decides ---------------------------------------
    const decision = await this.askReviewer(task, reviewerId, evidence);

    /*
     * A blocked summary overrides any model verdict.
     *
     * The model can be talked into an approval by a confident summary; the worker's own
     * words cannot. Measured case: summary `状态：BLOCKED，未宣称修复。` with a reviewer
     * that answered APPROVE.
     */
    if (decision.verdict === 'APPROVE' && summaryReportsBlocked(evidence)) {
      decision.verdict = 'REJECT';
      decision.reason =
        'blocked by evidence: the summary reports the work as BLOCKED or unfixed (' +
        decision.reason.slice(0, 160) +
        ')';
    }

      if (decision.verdict === 'UNDECIDED') {
        /*
         * Leave the task exactly where it is: VERIFY_PENDING, same rework_count.
         *
         * The reviewer was throttled, answered ambiguously or was unreachable; none of
         * that is evidence about the work. Releasing the reviewer lets the next
         * REVIEW_REQUEST pick it up again.
         */
        /*
         * Best effort: the reviewer was never granted the seat for this review, and
         * the task stays VERIFY_PENDING so the next REVIEW_REQUEST re-picks it. The
         * release needs a transactional pool, which a focused unit test does not
         * provide — skip it there rather than failing the whole review.
         */
        if (typeof (this.deps.pool as { connect?: unknown }).connect === 'function') {
          await releaseAgent(this.deps.pool, reviewerId).catch(() => undefined);
        }
        await this.deps.pool
          .query(
            `UPDATE tasks SET block_reason = $2 WHERE task_id = $1 AND status = 'VERIFY_PENDING'`,
            [taskId, `REVIEW_UNDECIDED: ${this.deps.scrubber.scrub(decision.reason).slice(0, 300)}`],
          )
          .catch(() => undefined);
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId: reviewerId,
          lifecycleState: 'IDLE',
          taskId,
          verdict: 'UNDECIDED',
        });
        return {
          taskId,
          verdict: 'UNDECIDED',
          status: task.status,
          reason: decision.reason,
        };
      }

    // ---- 4) apply, with the gateway re-verifying the HMAC -----------------
    try {
      const applied = await this.deps.gateway.approveOrRejectTask({
        taskId,
        reviewerAgentId: reviewerId,
        verdict: decision.verdict,
        evidenceRef,
        feedback: decision.reason,
      });


      if (decision.verdict === 'APPROVE') {
        await this.markApproved(task, reviewerId);
        return {
          taskId,
          verdict: 'APPROVE',
          status: applied.status,
          reason: decision.reason,
        };
      }

      await this.handleRejection(task, decision.reason, applied.circuitBreakerTriggered);
      return {
        taskId,
        verdict: 'REJECT',
        status: applied.status,
        reason: decision.reason,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.deps.wsHub.publishVisual('TOAST_ERROR', {
        reason: this.deps.scrubber.scrub(`review failed: ${reason}`).slice(0, 200),
        taskId,
      });
      return { taskId, verdict: 'SKIPPED', status: task.status, reason };
    }
  }

  /**
   * The task workspace, as counts and the newest file names.
   *
   * A workspace with zero files is the single strongest signal that a run produced
   * nothing, and it was the one thing the reviewer never saw: the checkpoint summary is
   * written by the worker itself.
   */
  private async describeWorkspace(task: ReviewTaskRow): Promise<string> {
    const zoneDir = path.join(this.deps.dataDir!, 'zones-workspaces', task.target_zone_id, 'tasks', task.task_id);
    let files: string[] = [];
    try {
      const entries = await fs.readdir(zoneDir, { withFileTypes: true, recursive: true });
      files = entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      return 'workspace: absent (the task wrote nothing to its sandbox)';
    }
    if (files.length === 0) return 'workspace: empty (the task wrote nothing to its sandbox)';
    const shown = files.slice(0, 12).join(', ');
    return `workspace: ${String(files.length)} file(s): ${shown}${files.length > 12 ? ', …' : ''}`;
  }

  /** Reads what the task actually produced; empty output is a real signal. */
  private async collectEvidence(task: ReviewTaskRow): Promise<string> {
    const checkpoint = await this.deps.pool.query<{
      compacted_summary: string | null;
      plan_checklist_json: unknown;
    }>(
      `SELECT compacted_summary, plan_checklist_json
         FROM task_checkpoints WHERE task_id = $1
         ORDER BY step_seq DESC LIMIT 1`,
      [task.task_id],
    );

    const summary = checkpoint.rows[0]?.compacted_summary ?? '';
    const objective = JSON.stringify(task.objective_spec).slice(0, 800);

    /*
     * A zone built by the foundry declares its own read-only probes. Loading them
     * was not enough: the reviewer was told only their *names*, so it had to accept
     * the author's word for what they returned. They are executed here, and a probe
     * that fails or refuses is reported as evidence rather than thrown — "the
     * declared check does not pass" is precisely what a reviewer needs to see.
     */
    const declared: { probes: readonly ZoneProbeDeclaration[]; error?: string } = this.deps.dataDir
      ? await readZoneProbeDeclarations(this.deps.dataDir, task.target_zone_id).catch(() => ({
          probes: [],
        }))
      : { probes: [] };
    const probeReport =
      this.deps.dataDir && declared.probes.length > 0
        ? await runZoneProbes(this.deps.dataDir, task.target_zone_id, declared.probes).catch(
            (err: unknown) =>
              `zoneProbes: could not run (${err instanceof Error ? err.message : String(err)})`,
          )
        : declared.error
          ? `zoneProbes: declaration unreadable (${declared.error})`
          : '';

    /*
     * What the task left on disk, and whether the artifacts it declared actually landed
     * in the depot. Neither was visible to the reviewer before: `task_checkpoints` only
     * holds what the worker chose to write, so a run that produced nothing at all and a
     * run that produced everything read the same.
     */
    /*
     * Written against the columns that exist.
     *
     * The previous statement referenced `d.id`, `d.artifact_key` and `d.task_id` — none of
     * which are on `depot_artifacts` — and called `jsonb_array_elements_text` on
     * `tasks.output_artifacts`, which is `text[]`. Every run raised, and the bare
     * `.catch(() => null)` reported that as "none declared", so the reviewer was told the
     * task declared no artifacts no matter what it declared.
     *
     * `CROSS JOIN LATERAL unnest(...)` is deliberate: it produces no row for an empty array,
     * so the counts are zero. `LEFT JOIN LATERAL … ON TRUE` produced one row and made
     * `COUNT(*)` read 1 for a task that declared nothing.
     */
    let artifactReport: string;
    try {
      const artifacts = await this.deps.pool.query<{
        total: string;
        landed: string;
        names: string | null;
      }>(
        `SELECT COUNT(a.val)::text AS total,
                COUNT(d.artifact_uri)::text AS landed,
                string_agg(a.val, ', ') AS names
           FROM tasks t
           CROSS JOIN LATERAL unnest(COALESCE(t.output_artifacts, ARRAY[]::text[])) AS a(val)
           LEFT JOIN depot_artifacts d
                  ON (d.artifact_uri = a.val OR d.file_name = a.val)
                 AND (d.producer_task_id = t.task_id OR d.producer_task_id IS NULL)
          WHERE t.task_id = $1`,
        [task.task_id],
      );
      const artifactRow = artifacts.rows[0];
      const declaredCount = Number(artifactRow?.total ?? 0);
      const landedCount = Number(artifactRow?.landed ?? 0);
      artifactReport =
        declaredCount === 0
          ? 'artifacts: none declared'
          : `artifacts: ${String(landedCount)}/${String(declaredCount)} landed` +
            (artifactRow?.names ? ` (${artifactRow.names.slice(0, 200)})` : '');
    } catch (err) {
      // Named in the evidence, never swallowed: a broken query must not look like an empty
      // task, which is exactly the confusion that hid this defect.
      artifactReport =
        'artifacts: query error (' +
        (err instanceof Error ? err.message.slice(0, 120) : 'unknown') +
        ')';
    }

    const workspaceReport = this.deps.dataDir
      ? await this.describeWorkspace(task)
      : 'workspace: not inspected (no dataDir)';

    return this.deps.scrubber.scrub(
      `objective=${objective}\nsummary=${summary || '(workers produced no summary)'}\n` +
        `tokens=${task.tokens_consumed}\nrework=${task.rework_count}\n` +
        `${artifactReport}\n${workspaceReport}` +
        (probeReport ? `\n${probeReport}` : ''),
    );
  }

  /**
   * Asks the reviewer model. A model failure falls back to a deterministic
   * verdict so a flaky upstream cannot stall the queue forever.
   */
  private async askReviewer(
    task: ReviewTaskRow,
    reviewerId: string,
    evidence: string,
  ): Promise<{ verdict: 'APPROVE' | 'REJECT' | 'UNDECIDED'; reason: string }> {
    const prompt =
      `你是 ${reviewerId}，正在验收工单「${task.title}」。\n` +
      `目标：${JSON.stringify(task.objective_spec).slice(0, 600)}\n` +
      `证据：\n${evidence}\n\n` +
      `只回答一行：APPROVE 或 REJECT，随后用一句话说明理由。`;

    try {
      const res = await this.deps.modelRouter.chatCompletion({
        routingTag: 'tier:workhorse',
        messages: [{ role: 'user', content: prompt }],
        /*
         * A verdict is one word plus a sentence — but the models this town runs on
         * think first. With 120 the entire budget went into `reasoning_content`,
         * `content` came back empty, and every review was scored REJECT: three
         * retries on a task whose work was actually finished. The budget is for the
         * reasoning *and* the answer now.
         */
        maxTokens: 900,
        // A reasoning model needs more than the router's 60s default; the verdict is
        // one word but it thinks first. Config-driven for the same reason.
        timeoutMs: cfg('gateway.llm_timeout_ms'),
        // Review runs on a timer after the worker settled, so it is the town's
        // own overhead rather than part of anyone's task budget (spec §5.3).
        quotaContext: {
          isSystemOverhead: true,
          zoneId: task.target_zone_id,
          agentId: reviewerId,
        },
      });
      const text = (res.message.content ?? '').trim();
      /*
       * No verdict text means no approval.
       *
       * `content` is routinely empty when a reasoning model spends its budget thinking.
       * The old rule read "the summary looked non-empty" as an approval, which is how
       * tasks whose summary said `状态：BLOCKED，未宣称修复。` were marked COMPLETED —
       * found by id as 0b0919da and 3302f4d5. An absent verdict is not a yes.
       *
       * A reviewer that produced nothing did not inspect anything, so the task goes back
       * for human review rather than being closed on the strength of its own summary.
       */
      if (text.length === 0) {
        /*
         * Not a rejection: nothing was inspected.
         *
         * A REJECT here spent one of three reworks on a reviewer that produced no
         * answer at all, so an exhausted budget ran a finished task into
         * FAILED_ESCALATED. `UNDECIDED` returns the task to the queue unchanged.
         */
        return {
          verdict: 'UNDECIDED',
          reason:
            'reviewer returned no verdict (budget spent thinking); ' +
            'the work is unverified, the task stays awaiting review and no rework was spent',
        };
      }
      /*
       * The verdict is the first standalone verdict word, not a substring.
       *
       * `"I cannot APPROVE this. REJECT."` used to pass as APPROVE because the REJECT
       * sat outside the first 12 characters. A line that starts with one word (optionally
       * followed by punctuation) is what the prompt asks for; anything else — including a
       * sentence that argues both ways — is undecided and goes to a human.
       */
      const firstVerdict = /^\s*(APPROVE|REJECT)\b/i.exec(text);
      if (!firstVerdict) {
        return {
          verdict: 'UNDECIDED',
          reason:
            'reviewer answer did not start with APPROVE or REJECT, so the verdict is ' +
            'ambiguous; the task stays awaiting review. Answer begins: ' +
            text.slice(0, 160),
        };
      }
      const verdict = firstVerdict[1]!.toUpperCase() === 'APPROVE' ? 'APPROVE' : 'REJECT';
      return { verdict, reason: text.slice(0, 300) };
    } catch (err) {
      /*
       * Deterministic fallback: accept when the worker produced a summary, reject
       * when it produced nothing. Never leave the task pending.
       *
       * Rate limiting is called out separately because it is the one case where a
       * rejection is actively wrong: the worker did nothing wrong, the reviewer was
       * throttled, and a REJECT spends one of three reworks on it. Measured on the
       * live town — an exhausted TPM pool turned a finished task into three rounds
       * and a terminal failure.
       */
      const raw = err instanceof Error ? err.message : String(err);
      /*
       * An unreachable reviewer is not a judgement either.
       *
       * This used to be REJECT, which spent a rework on the worker for the reviewer's
       * outage. It is never an approval — an absent inspection cannot pass work — so the
       * honest outcome is UNDECIDED: the task keeps waiting and can be re-reviewed.
       */
      return {
        verdict: 'UNDECIDED',
        reason:
          `reviewer unavailable (${raw.slice(0, 80)}); the task stays awaiting review ` +
          'and no rework was spent',
      };
    }
  }

  private async markApproved(task: ReviewTaskRow, reviewerId: string): Promise<void> {
    /*
     * Both agents go through `releaseAgent`, not a bare UPDATE.
     *
     * The hand-written UPDATE left the `zone_leases` row open until its TTL and never
     * enqueued `ZONE_SLOT_OPENED`, so the next agent waiting on that zone slept through a
     * slot that was already free. `releaseAgent` releases the lease, resets the agent and
     * wakes the door queue in one transaction.
     */
    const assignees = await this.deps.pool.query<{ assigned_agent_id: string | null }>(
      `SELECT assigned_agent_id FROM tasks WHERE task_id = $1`,
      [task.task_id],
    );
    /*
     * Each agent released once.
     *
     * A manager may review work from its own zone, which puts the same agent in both lists;
     * releasing it twice can enqueue `ZONE_SLOT_OPENED` twice, dispatching one waiter for a
     * single freed slot.
     */
    const toRelease = new Set<string>();
    for (const row of assignees.rows) {
      if (row.assigned_agent_id) toRelease.add(row.assigned_agent_id);
    }
    toRelease.add(reviewerId);
    for (const agentId of toRelease) {
      await releaseAgent(this.deps.pool, agentId);
    }

    // Archive the verdict as a level-5 voucher so the annals can be drilled to it.
    await this.deps.pool.query(
      `INSERT INTO archive_events (event_category, source_id, task_id, summary_text, payload_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        'TASK_APPROVED',
        reviewerId,
        task.task_id,
        `approved: ${task.title.slice(0, 160)}`,
        JSON.stringify({ reviewerId, tokens: task.tokens_consumed }),
      ],
    );

    // Zero-wait promotion, before the reviewer is released: the next plan is
    // already H1 by the time anyone looks. Failure here must not fail the close.
    if (this.deps.promoteHorizon) {
      await this.deps.promoteHorizon(task.task_id).catch((err: unknown) =>
        console.warn('[reviewer] horizon promotion failed: ' + (err instanceof Error ? err.message : 'unknown')),
      );
    }

    await recordTaskSettlementV72(this.deps.pool, {
      taskId: task.task_id,
      verdict: 'PASS',
      reviewerId,
      summary: task.title,
      tokens: Number(task.tokens_consumed ?? 0),
    });
    this.deps.wsHub.publishWork?.('TASK_CHANGED', {
      resourceRef: `task:${task.task_id}`,
      taskId: task.task_id,
      state: 'COMPLETED',
    });
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: reviewerId,
      lifecycleState: 'IDLE',
      taskId: task.task_id,
      verdict: 'APPROVE',
    });
  }

  private async handleRejection(
    task: ReviewTaskRow,
    reason: string,
    circuitBroken: boolean,
  ): Promise<void> {
    // Feed the rework reason into the playbook library so the same mistake is
    // not repeated (chain: rejection -> sanitized experience card).
    if (this.deps.ingestPlaybook) {
      await this.deps
        .ingestPlaybook({
          zoneId: task.target_zone_id,
          whenScenario: `执行工单「${task.title.slice(0, 80)}」时`,
          pitfallWarning: reason.slice(0, 200),
          provenSolution: '返工时先复核验收标准再动手',
          confidenceScore: 0.5,
        })
        .catch((err: unknown) =>
          console.warn('[reviewer] playbook ingest failed: ' + (err instanceof Error ? err.message : 'unknown')),
        );
    }

    if (circuitBroken && this.deps.selfHeal) {
      await this.deps.selfHeal(task.task_id).catch((err: unknown) =>
        console.warn('[reviewer] self-heal failed: ' + (err instanceof Error ? err.message : 'unknown')),
      );
    }

    // Under the rework cap: hand the task back to the worker instead of letting
    // it sit in REJECTED_REWORK. The worker is woken at priority 100 so the
    // rework jumps ahead of new work in the same zone.
    if (!circuitBroken && this.deps.requeueForRework) {
      const worker = await this.deps.pool.query<{ assigned_agent_id: string | null }>(
        'SELECT assigned_agent_id FROM tasks WHERE task_id = $1',
        [task.task_id],
      );
      const agentId = worker.rows[0]?.assigned_agent_id;
      if (agentId) {
        await this.deps
          .requeueForRework({
            taskId: task.task_id,
            zoneId: task.target_zone_id,
            agentId,
          })
          .catch((err: unknown) =>
            console.warn('[reviewer] rework requeue failed: ' + (err instanceof Error ? err.message : 'unknown')),
          );
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId,
          lifecycleState: 'DISPATCHED',
          taskId: task.task_id,
          verdict: 'REWORK',
        });
      }
    }

    await recordTaskSettlementV72(this.deps.pool, {
      taskId: task.task_id,
      verdict: 'FAIL',
      reviewerId: task.reviewer_agent_id ?? 'mayor',
      summary: reason,
    });
    this.deps.wsHub.publishWork?.('TASK_CHANGED', {
      resourceRef: `task:${task.task_id}`,
      taskId: task.task_id,
      state: circuitBroken ? 'FAILED_ESCALATED' : 'QUEUED',
      reason: reason.slice(0, 120),
    });
    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: task.reviewer_agent_id ?? 'mayor',
      lifecycleState: 'IDLE',
      taskId: task.task_id,
      verdict: 'REJECT',
      circuitBroken,
    });
  }

  /**
   * Parks a task whose reviewer cannot exist.
   *
   * The row stays VERIFY_PENDING — a task nobody inspected is not a passed task —
   * but the agent and its slot are released so the zone is not blocked, and the
   * reason travels to the console instead of a 3D orb.
   */
  private async parkWithoutReviewer(taskId: string, why: string): Promise<void> {
    await this.deps.pool.query(
      `UPDATE tasks
          SET objective_spec = objective_spec || jsonb_build_object('parkedReason', $2::text),
              updated_at = NOW()
        WHERE task_id = $1`,
      [taskId, why.slice(0, 300)],
    );
    /*
     * Through `releaseAgent`, not a hand-written UPDATE.
     *
     * The inline version cleared the agent row but left its `zone_leases` row open and never
     * enqueued `ZONE_SLOT_OPENED`, so the next waiter at that zone slept through a slot that
     * was already free.
     */
    const holders = await this.deps.pool.query<{ assigned_agent_id: string | null }>(
      `SELECT assigned_agent_id FROM tasks WHERE task_id = $1`,
      [taskId],
    );
    for (const row of holders.rows) {
      if (row.assigned_agent_id) await releaseAgent(this.deps.pool, row.assigned_agent_id);
    }
    /*
     * The horizon does NOT advance here.
     *
     * Promotion is what moves a plan past a milestone, and this task has no verdict;
     * advancing on a missing reviewer would let an uninspected result stand as the
     * milestone's evidence (F03).
     */
    this.deps.wsHub.publishVisual('TOAST_ERROR', { reason: why, taskId });
  }
}

/** True when a role is allowed to review at all (kept for callers/tests). */
export function roleCanReview(role: AgentRole): boolean {
  return role !== 'WORKER_NPC';
}
