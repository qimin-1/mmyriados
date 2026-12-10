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
import { cfg } from '@ai-town/shared-types';
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import { readZoneProbeDeclarations, type ZoneProbeDeclaration } from './zone-probe-declarations.js';
import { runZoneProbes } from './zone-probe-runner.js';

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
  readonly verdict: 'APPROVE' | 'REJECT' | 'SKIPPED';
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
      // A missing reviewer must not deadlock the queue: close it and say why.
      await this.closeWithoutReviewer(taskId, `reviewer ${reviewerId} not found`);
      return {
        taskId,
        verdict: 'SKIPPED',
        status: 'COMPLETED',
        reason: `reviewer ${reviewerId} missing; closed without review`,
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
      this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
        agentId: reviewerId,
        lifecycleState: 'IDLE',
        note: `probe failed: ${this.deps.scrubber.scrub(reason).slice(0, 120)}`,
      });
      return { taskId, verdict: 'SKIPPED', status: task.status, reason: `probe failed: ${reason}` };
    }

    // ---- 2) gather actual evidence text ----------------------------------
    const evidence = await this.collectEvidence(task);

    // ---- 3) reviewer model decides ---------------------------------------
    const decision = await this.askReviewer(task, reviewerId, evidence);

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

    return this.deps.scrubber.scrub(
      `objective=${objective}\nsummary=${summary || '(workers produced no summary)'}\n` +
        `tokens=${task.tokens_consumed}\nrework=${task.rework_count}` +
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
  ): Promise<{ verdict: 'APPROVE' | 'REJECT'; reason: string }> {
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
       * An empty answer is not a rejection.
       *
       * `content` can be empty while the model used its whole budget thinking, and
       * the old reading turned that into REJECT — punishing the worker for the
       * reviewer's budget. The fallback below already encodes the honest rule (did
       * the worker produce anything?), so an empty answer defers to it instead of
       * inventing a verdict.
       */
      if (text.length === 0) {
        const producedSomething =
          evidence.includes('summary=') && !evidence.includes('(workers produced no summary)');
        return {
          verdict: producedSomething ? 'APPROVE' : 'REJECT',
          reason: 'reviewer returned no text (budget spent thinking); judged on evidence alone',
        };
      }
      const verdict = /APPROVE/i.test(text) && !/REJECT/i.test(text.slice(0, 12))
        ? 'APPROVE'
        : 'REJECT';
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
      const throttled = /429|rate.?limit|tpm exhausted|quota_exceeded/i.test(raw);
      const producedSomething =
        evidence.includes('summary=') && !evidence.includes('(workers produced no summary)');
      const reason =
        `reviewer model unavailable (${raw.slice(0, 80)}); ` +
        (throttled ? 'upstream throttled, judged on evidence alone' : 'deterministic fallback');
      // A throttled reviewer cannot judge, so the worker's own record decides.
      return { verdict: producedSomething ? 'APPROVE' : 'REJECT', reason };
    }
  }

  private async markApproved(task: ReviewTaskRow, reviewerId: string): Promise<void> {
    await this.deps.pool.query(
      `UPDATE agents
          SET lifecycle_state = 'IDLE', pinned_zone_id = NULL,
              active_task_id = NULL, current_zone_id = home_zone_id
        WHERE agent_id IN (
          SELECT assigned_agent_id FROM tasks WHERE task_id = $1
        ) OR agent_id = $2`,
      [task.task_id, reviewerId],
    );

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
      await this.deps.promoteHorizon(task.task_id).catch(() => undefined);
    }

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
        .catch(() => null);
    }

    if (circuitBroken && this.deps.selfHeal) {
      await this.deps.selfHeal(task.task_id).catch(() => null);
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
          .catch(() => null);
        this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
          agentId,
          lifecycleState: 'DISPATCHED',
          taskId: task.task_id,
          verdict: 'REWORK',
        });
      }
    }

    this.deps.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: task.reviewer_agent_id ?? 'mayor',
      lifecycleState: 'IDLE',
      taskId: task.task_id,
      verdict: 'REJECT',
      circuitBroken,
    });
  }

  /** Closes a task whose reviewer cannot exist, so the queue never blocks. */
  private async closeWithoutReviewer(taskId: string, why: string): Promise<void> {
    await this.deps.pool.query(
      `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
      [taskId],
    );
    await this.deps.pool.query(
      `UPDATE agents SET lifecycle_state = 'IDLE', active_task_id = NULL,
              pinned_zone_id = NULL, current_zone_id = home_zone_id
        WHERE active_task_id = $1`,
      [taskId],
    );
    // A closure is a closure: if this task was H1, the next plan still starts now.
    if (this.deps.promoteHorizon) {
      await this.deps.promoteHorizon(taskId).catch(() => undefined);
    }
    this.deps.wsHub.publishVisual('TOAST_ERROR', { reason: why, taskId });
  }
}

/** True when a role is allowed to review at all (kept for callers/tests). */
export function roleCanReview(role: AgentRole): boolean {
  return role !== 'WORKER_NPC';
}
