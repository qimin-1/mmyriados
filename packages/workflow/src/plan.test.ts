/**
 * Plan compiler tests, anchored on the V7.2 §04.3 example.
 *
 * The example graph in the spec is the acceptance fixture: if the compiler rejects
 * the documented plan, publishing a real goal fails for a reason the owner cannot
 * see. The rest of the suite pins each publish precondition to its own issue code.
 */
import { describe, expect, it } from 'vitest';

import {
  compilePlan,
  conditionSatisfied,
  initialNodeStates,
  isRunFinished,
  nextReadyNodes,
  runOutcome,
  type PlanEdgeInput,
  type PlanGraph,
  type PlanNode,
} from './plan.js';

/** The §04.3 sample, verbatim in structure (triplet edges). */
type MutableGraph = {
  version: number;
  entry: string;
  nodes: PlanNode[];
  edges: PlanEdgeInput[];
};
const clone = (value: PlanGraph): MutableGraph =>
  JSON.parse(JSON.stringify(value)) as MutableGraph;

const SPEC_EXAMPLE: PlanGraph = {
  version: 1,
  entry: 'snapshot',
  nodes: [
    { id: 'snapshot', kind: 'TASK', zone: 'zone.perception', capability: 'state.read', output: 'SnapshotV1', accept: 'fresh_or_explicit_unknown' },
    { id: 'verify', kind: 'VERIFY', accept: 'source_and_time_match' },
    { id: 'notify', kind: 'NOTIFY', template: 'approved_summary' },
    { id: 'hold', kind: 'WAIT', timeout: 'PT30M' },
    { id: 'done', kind: 'END', result: 'SUCCESS' },
    { id: 'issue', kind: 'END', result: 'NEEDS_REVIEW' },
    { id: 'resume', kind: 'TASK', zone: 'zone.perception', capability: 'state.read', output: 'SnapshotV1', accept: 'fresh_or_explicit_unknown' },
  ],
  edges: [
    ['snapshot', 'ok', 'verify'],
    ['snapshot', 'error', 'hold'],
    ['verify', 'ok', 'notify'],
    ['verify', 'error', 'issue'],
    ['notify', 'ok', 'done'],
    ['notify', 'error', 'issue'],
    ['hold', 'ready', 'resume'],
    ['resume', 'ok', 'verify'],
    ['resume', 'error', 'issue'],
    ['hold', 'timeout', 'issue'],
  ],
};

function codes(raw: unknown): string[] {
  const result = compilePlan(raw);
  return result.ok ? [] : result.issues.map((entry) => entry.code);
}

describe('compilePlan', () => {
  it('accepts the §04.3 example plan', () => {
    const result = compilePlan(SPEC_EXAMPLE);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    expect(result.plan.entry).toBe('snapshot');
    expect([...result.plan.ends].sort()).toEqual(['done', 'issue']);
    expect(result.plan.order[0]).toBe('snapshot');
    expect(result.plan.order).toHaveLength(7);
  });

  it('rejects the same plan in a cycle', () => {
    const cyclic = clone(SPEC_EXAMPLE);
    cyclic.edges = [...cyclic.edges, ['verify', 'loop', 'snapshot']];
    expect(codes(cyclic)).toContain('PLAN_HAS_CYCLE');
  });

  it('rejects a node without an exit, so no path silently dead-ends', () => {
    const stuck = clone(SPEC_EXAMPLE);
    stuck.edges = stuck.edges.filter((edge) => (edge as readonly string[])[0] !== 'notify');
    expect(codes(stuck)).toEqual(expect.arrayContaining(['NODE_NO_EXIT']));
  });

  it('rejects an edge pointing at a node that does not exist', () => {
    const dangling = clone(SPEC_EXAMPLE);
    dangling.edges = [...dangling.edges, ['notify', 'ok', 'ghost']];
    expect(codes(dangling)).toContain('EDGE_TARGET_MISSING');
  });

  it('rejects a second entry or an orphaned node', () => {
    const orphan = clone(SPEC_EXAMPLE);
    orphan.nodes = [...orphan.nodes, { id: 'loner', kind: 'END', result: 'SUCCESS' }];
    const result = codes(orphan);
    expect(result).toContain('NODE_ORPHANED');
  });

  it('requires a TASK to name zone and acceptance', () => {
    const vague = clone(SPEC_EXAMPLE);
    vague.nodes = vague.nodes.map((node) =>
      node.id === 'snapshot' ? { id: 'snapshot', kind: 'TASK' } : node,
    );
    expect(codes(vague)).toEqual(
      expect.arrayContaining(['TASK_ZONE_INVALID', 'TASK_ACCEPT_MISSING']),
    );
  });

  it('requires a DECIDE to carry a typed comparison and a default exit', () => {
    const decide = clone(SPEC_EXAMPLE);
    decide.nodes = [
      ...decide.nodes,
      { id: 'choose', kind: 'DECIDE' },
    ];
    decide.edges = [
      ['snapshot', 'ok', 'choose'],
      ['choose', 'yes', 'done'],
      ['choose', 'error', 'issue'],
      ...decide.edges.filter((edge) => (edge as readonly string[])[2] !== 'verify'),
    ];
    expect(codes(decide)).toEqual(
      expect.arrayContaining(['DECIDE_EXPR_MISSING', 'DECIDE_NO_DEFAULT']),
    );
  });

  it('bounds QUORUM by the number of branches it can count', () => {
    const quorum = clone(SPEC_EXAMPLE);
    quorum.nodes = [...quorum.nodes, { id: 'join', kind: 'JOIN', mode: 'QUORUM', quorum: 5 }];
    quorum.edges = [...quorum.edges, ['verify', 'ok', 'join'], ['join', 'ok', 'done']];
    expect(codes(quorum)).toContain('GATE_QUORUM_INVALID');
  });

  it('caps inline subflow nesting at three', () => {
    const leaf: PlanGraph = {
      version: 1,
      entry: 'a',
      nodes: [{ id: 'a', kind: 'END', result: 'SUCCESS' }],
      edges: [],
    };
    const level3: PlanGraph = {
      version: 1,
      entry: 's3',
      nodes: [
        { id: 's3', kind: 'SUBFLOW', plan: leaf },
        { id: 'end3', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [['s3', 'ok', 'end3'], ['s3', 'error', 'end3']],
    };
    const level2: PlanGraph = {
      version: 1,
      entry: 's2',
      nodes: [
        { id: 's2', kind: 'SUBFLOW', plan: level3 },
        { id: 'end2', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [['s2', 'ok', 'end2'], ['s2', 'error', 'end2']],
    };
    const level1: PlanGraph = {
      version: 1,
      entry: 's1',
      nodes: [
        { id: 's1', kind: 'SUBFLOW', plan: level2 },
        { id: 'end1', kind: 'END', result: 'SUCCESS' },
      ],
      edges: [['s1', 'ok', 'end1'], ['s1', 'error', 'end1']],
    };
    // s1 -> s2 -> s3 -> leaf is four levels: refused.
    expect(codes(level1)).toContain('PLAN_NESTING_TOO_DEEP');
    // Dropping one level is accepted.
    expect(codes(level2)).toEqual([]);
  });

  it('reports a plan with no END', () => {
    const headless: PlanGraph = {
      version: 1,
      entry: 'a',
      nodes: [
        { id: 'a', kind: 'WAIT', timeout: 'PT5M' },
        { id: 'b', kind: 'WAIT', timeout: 'PT5M' },
      ],
      edges: [['a', 'ready', 'b']],
    };
    expect(codes(headless)).toEqual(
      expect.arrayContaining(['NODE_NO_EXIT', 'PLAN_NO_END']),
    );
  });
});

describe('run progression', () => {
  it('moves along success edges and finishes SUCCEEDED', () => {
    const result = compilePlan(SPEC_EXAMPLE);
    if (!result.ok) throw new Error('fixture must compile');
    const plan = result.plan;
    const states = initialNodeStates(plan);
    // The entry starts READY; it has no incoming edge, so it is not "next".
    expect(states.get('snapshot')).toBe('READY');
    expect(nextReadyNodes(plan, states)).toEqual([]);

    states.set('snapshot', 'SUCCEEDED');
    expect(nextReadyNodes(plan, states)).toEqual(['verify']);

    states.set('verify', 'SUCCEEDED');
    expect(nextReadyNodes(plan, states)).toEqual(['notify']);

    states.set('notify', 'SUCCEEDED');
    expect(nextReadyNodes(plan, states)).toEqual(['done']);
    expect(isRunFinished(plan, states)).toBe(false);

    states.set('done', 'SUCCEEDED');
    expect(isRunFinished(plan, states)).toBe(true);
    expect(runOutcome(plan, states)).toBe('SUCCEEDED');
  });

  it('follows the failure exit instead of stalling', () => {
    const result = compilePlan(SPEC_EXAMPLE);
    if (!result.ok) throw new Error('fixture must compile');
    const plan = result.plan;
    const states = initialNodeStates(plan);
    states.set('snapshot', 'FAILED');
    expect(nextReadyNodes(plan, states)).toEqual(['hold']);
    // A WAIT that expired is FAILED with the named outcome `timeout`, which is what
    // enables its timeout exit rather than the generic error exit.
    states.set('hold', 'FAILED');
    expect(
      nextReadyNodes(plan, states, new Map<string, readonly string[]>([['hold', ['timeout']]])),
    ).toEqual(['issue']);
    states.set('issue', 'SUCCEEDED');
    expect(isRunFinished(plan, states)).toBe(true);
    // Reaching only the NEEDS_REVIEW end is not a success.
    expect(runOutcome(plan, states)).toBe('FAILED');
  });

  it('does not fire edges from a node that is still running', () => {
    expect(conditionSatisfied('ok', 'RUNNING')).toBe(false);
    expect(conditionSatisfied('ok', 'SUCCEEDED')).toBe(true);
  });
});
