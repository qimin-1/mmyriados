/**
 * Gap 4 — a review that inspected nothing must not close a task.
 *
 * Two tasks were found in the live database marked COMPLETED whose own checkpoint summary
 * read `状态：BLOCKED，未宣称修复。` (`0b0919da`, `3302f4d5`). The mechanism was the
 * fallback in `askReviewer`: an empty `content` — the normal shape when a reasoning model
 * spends its budget thinking — and a `catch` on an unreachable upstream both fell back to
 * "the summary looked non-empty, so approve".
 *
 * These tests pin the direction of that fallback. Nothing here asserts a particular
 * verdict string from a model: the model is stubbed, because the subject is what this code
 * does when the model gives it nothing.
 */
import { describe, expect, it, vi } from 'vitest';

import { ReviewerRunner, summaryReportsBlocked } from './reviewer-runner.js';

/** The smallest pool that answers the queries `runReview` makes. */
function makePool(options: {
  status?: string;
  summary?: string;
  artifacts?: { total: string; landed: string; names: string | null };
  assignees?: string[];
}) {
  const calls: string[] = [];
  /** `releaseAgent` runs inside `withTransaction`, which connects and queries the client. */
  const answer = (sql: string) => {
    calls.push(sql.replace(/\s+/g, ' ').trim().slice(0, 60));
    const text = sql.replace(/\s+/g, ' ');
    // The narrowest patterns first: `SELECT assigned_agent_id FROM tasks` also contains
    // `FROM tasks`, so matching the wide one first swallowed it.
    if (text.includes('SELECT assigned_agent_id FROM tasks')) {
      return {
        rows: (options.assignees ?? ['worker-1']).map((id) => ({ assigned_agent_id: id })),
        rowCount: 1,
      };
    }
    if (text.includes('FROM tasks WHERE task_id = $1')) {
      return {
        rows: [
          {
            task_id: 't-1',
            title: '修复登录',
            target_zone_id: 'zone.a',
            reviewer_agent_id: 'auditor-1',
            status: options.status ?? 'VERIFY_PENDING',
            objective_spec: { goal: 'login works' },
            rework_count: 0,
            tokens_consumed: 100,
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes('SELECT role FROM agents')) {
      return { rows: [{ role: 'AUDITOR_MECHANIC' }], rowCount: 1 };
    }
    if (text.includes('FROM task_checkpoints')) {
      return {
        rows: [{ compacted_summary: options.summary ?? 'did the work', plan_checklist_json: null }],
        rowCount: 1,
      };
    }
    if (text.includes('depot_artifacts')) {
      const a = options.artifacts ?? { total: '0', landed: '0', names: null };
      return { rows: [a], rowCount: 1 };
    }
    // `releaseAgent` selects the open lease first; no lease keeps the rest of its
    // transaction on the path this test does not care about.
    return { rows: [], rowCount: 0 };
  };

  const client = { query: vi.fn(async (sql: string) => answer(sql)), release: vi.fn() };
  const pool = {
    query: vi.fn(async (sql: string) => answer(sql)),
    connect: vi.fn(async () => client),
  };
  return { pool, calls, client };
}

function makeDeps(pool: unknown, overrides: Record<string, unknown> = {}) {
  const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
  return {
    published,
    deps: {
      pool: pool as never,
      hmacSecret: 'test-hmac',
      maxManagerReworks: 3,
      gateway: {
        recordInspectionProbe: async () => ({ evidenceRef: 'evid_1_abc', ts: 1 }),
        approveOrRejectTask: async (input: { verdict: string }) => ({
          status: input.verdict === 'APPROVE' ? 'COMPLETED' : 'REJECTED_REWORK',
          reworkCount: 1,
          circuitBreakerTriggered: false,
        }),
      },
      modelRouter: {
        chatCompletion: vi.fn(async () => ({
          message: { content: 'APPROVE\nlooks done' },
          usage: { totalTokens: 10 },
        })),
      },
      scrubber: { scrub: (s: string) => s },
      wsHub: {
        publishVisual: (type: string, payload: Record<string, unknown>) => {
          published.push({ type, payload });
        },
        pushCyberPulse: () => undefined,
      },
      ...overrides,
    } as never,
  };
}

describe('the blocked-signal detector', () => {
  it('recognises the exact wording found on the two mis-approved tasks', () => {
    expect(summaryReportsBlocked('summary=**状态：BLOCKED，未宣称修复。**\n')).toBe(true);
  });

  it('recognises the other forms the workers emit', () => {
    for (const summary of [
      'summary=状态：FAILED\n',
      'summary=未能修复该问题\n',
      'summary=无法修复：上游拒绝\n',
      'summary=NOT FIXED\n',
    ]) {
      expect(summaryReportsBlocked(summary), summary).toBe(true);
    }
  });

  it('does not read the objective as a signal', () => {
    // A task *about* fixing blocked behaviour must not trip its own review.
    const evidence = 'objective={"goal":"fix the BLOCKED state"}\nsummary=done, tests pass\n';
    expect(summaryReportsBlocked(evidence)).toBe(false);
  });

  it('does not match an ordinary completed summary', () => {
    expect(summaryReportsBlocked('summary=已完成，全部测试通过\n')).toBe(false);
  });
});

describe('a reviewer that answers nothing', () => {
  it('returns UNDECIDED (not REJECT) when content is empty — no rework is spent', async () => {
    const { pool } = makePool({ summary: '状态：BLOCKED，未宣称修复。' });
    const { deps } = makeDeps(pool);
    // The shape a budget-exhausted reasoning model actually returns.
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async () => ({ message: { content: '' }, usage: { totalTokens: 900 } }),
    );

    const runner = new ReviewerRunner(deps);
    const outcome = await runner.runReview('t-1');

    expect(outcome.verdict).toBe('UNDECIDED');
    expect(outcome.status).not.toBe('COMPLETED');
    expect(outcome.reason).toContain('unverified');
  });

  it('returns UNDECIDED (not REJECT) when the upstream throws — no rework is spent', async () => {
    const { pool } = makePool({ summary: '状态：FAILED，未能修复' });
    const { deps } = makeDeps(pool);
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async () => {
        throw new Error('upstream 502');
      },
    );

    const runner = new ReviewerRunner(deps);
    const outcome = await runner.runReview('t-1');

    expect(outcome.verdict).toBe('UNDECIDED');
    expect(outcome.status).not.toBe('COMPLETED');
  });

  it('returns UNDECIDED for a throttled reviewer — silence is not a pass and not a rework', async () => {
    const { pool } = makePool({ summary: 'done' });
    const { deps } = makeDeps(pool);
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async () => {
        throw new Error('429 rate limit exceeded');
      },
    );

    const runner = new ReviewerRunner(deps);
    const outcome = await runner.runReview('t-1');

    expect(outcome.verdict).toBe('UNDECIDED');
    expect(outcome.status).not.toBe('COMPLETED');
  });
});

describe('a model that says APPROVE over a blocked summary', () => {
  it('is overridden by the evidence', async () => {
    const { pool } = makePool({ summary: '**状态：BLOCKED，未宣称修复。**' });
    const { deps } = makeDeps(pool);
    // The model was talked into an approval by a confident-sounding summary.
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async () => ({ message: { content: 'APPROVE\nall good' }, usage: { totalTokens: 20 } }),
    );

    const runner = new ReviewerRunner(deps);
    const outcome = await runner.runReview('t-1');

    // A blocked summary is a real judgement about the work, so the verdict stays REJECT.
    expect(outcome.verdict).toBe('REJECT');
    expect(outcome.reason).toContain('blocked by evidence');
  });

  it('stands when the summary does not report a block', async () => {
    const { pool } = makePool({ summary: '已完成，测试通过' });
    const { deps } = makeDeps(pool);

    const runner = new ReviewerRunner(deps);
    const outcome = await runner.runReview('t-1');

    expect(outcome.verdict).toBe('APPROVE');
  });
});

describe('the evidence the reviewer sees', () => {
  it('includes the artifact landing count', async () => {
    const { pool } = makePool({
      summary: 'done',
      artifacts: { total: '3', landed: '1', names: 'a.json, b.json, c.json' },
    });
    const { deps } = makeDeps(pool);
    let prompt = '';
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async (input: { messages: Array<{ content: string }> }) => {
        prompt = input.messages[0]!.content;
        return { message: { content: 'APPROVE\nok' }, usage: { totalTokens: 5 } };
      },
    );

    await new ReviewerRunner(deps).runReview('t-1');

    expect(prompt).toContain('artifacts: 1/3 landed');
  });

  it('says so when the task wrote nothing at all', async () => {
    const { pool } = makePool({ summary: 'done' });
    const { deps } = makeDeps(pool, { dataDir: '/nonexistent-root-xyz' });
    let prompt = '';
    (deps as { modelRouter: { chatCompletion: unknown } }).modelRouter.chatCompletion = vi.fn(
      async (input: { messages: Array<{ content: string }> }) => {
        prompt = input.messages[0]!.content;
        return { message: { content: 'REJECT\nnothing there' }, usage: { totalTokens: 5 } };
      },
    );

    await new ReviewerRunner(deps).runReview('t-1');

    expect(prompt).toContain('workspace:');
  });
});

describe('the lease after a verdict', () => {
  it('releases the assignee and the reviewer through releaseAgent, not a bare UPDATE', async () => {
    // An approval, so `markApproved` runs — the path that used to write the agent row
    // directly and leak the lease.
    const { pool, client } = makePool({ summary: '已完成，测试通过', assignees: ['worker-1', 'worker-2'] });
    const { deps } = makeDeps(pool);

    const outcome = await new ReviewerRunner(deps).runReview('t-1');
    expect(outcome.verdict).toBe('APPROVE');

    // `releaseAgent` begins its transaction by selecting the open lease; the hand-written
    // UPDATE this replaced never touched `zone_leases` at all.
    const leaseLookups = (client.query as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (call) => String(call[0]).includes('FROM zone_leases'),
    );
    // Two assignees plus the reviewer, each released once.
    expect(leaseLookups.length).toBe(3);
    // And no hand-written agent UPDATE survived next to it.
    const bareAgentUpdates = (pool.query as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (call) => /UPDATE agents\s+SET lifecycle_state/.test(String(call[0])),
    );
    expect(bareAgentUpdates.length).toBe(0);
  });
});
