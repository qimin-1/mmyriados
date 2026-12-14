/**
 * Workflow plans: the executable half of a long-term goal (V7.2 §04.3).
 *
 * A campaign stores what the owner asked for. A plan says which nodes run, in which
 * zone, with which inputs and acceptance, and what happens on failure. This module
 * is deliberately pure: it validates and compiles a plan graph, and answers "which
 * node may run next" given real node states. It owns no database and calls no model,
 * so the run engine's progression rules are testable without a town.
 *
 * The compiler is strict on purpose. §04.3 lists the publish preconditions — one
 * entry, an acyclic graph, reachable terminals, no missing failure exits, bounded
 * nesting — and every one of them is a separate issue code here, because a plan that
 * ignores them fails later as a silent stall rather than as a rejected publish.
 */

export const PLAN_NODE_KINDS = [
  'TASK',
  'SUBFLOW',
  'DECIDE',
  'FORK',
  'JOIN',
  'WAIT',
  'APPROVAL',
  'VERIFY',
  'NOTIFY',
  'COMPENSATE',
  'END',
] as const;

export type PlanNodeKind = (typeof PLAN_NODE_KINDS)[number];

/** §04.3: DECIDE only compares typed values; it may not execute arbitrary code. */
export const COMPARE_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in'] as const;
export type CompareOp = (typeof COMPARE_OPS)[number];

export interface PlanExpr {
  readonly op: CompareOp;
  /** A path into the run context, e.g. `nodes.snapshot.output.count`. */
  readonly left: string;
  readonly right: unknown;
}

export interface PlanNode {
  readonly id: string;
  readonly kind: PlanNodeKind;
  /** Target zone for work nodes (`zone.*`, `ext.*`, `edge.*`). */
  readonly zone?: string;
  /** Capability the zone must provide, e.g. `state.read`. */
  readonly capability?: string;
  readonly output?: string;
  /** What counts as done. Required for TASK / VERIFY. */
  readonly accept?: string;
  /** ISO-8601 duration, e.g. `PT30M`. */
  readonly timeout?: string;
  readonly budget?: number;
  readonly template?: string;
  readonly approverRule?: string;
  readonly expr?: PlanExpr;
  readonly mode?: 'ALL' | 'ANY' | 'QUORUM';
  readonly quorum?: number;
  readonly result?: 'SUCCESS' | 'FAILURE' | 'NEEDS_REVIEW';
  /** Inline subflow. §04.3 caps nesting at 3. */
  readonly plan?: PlanGraph;
}

export interface PlanEdge {
  readonly from: string;
  readonly condition: string;
  readonly to: string;
}

export type PlanEdgeInput = PlanEdge | readonly [string, string, string];

export interface PlanGraph {
  readonly version: number;
  readonly entry: string;
  readonly nodes: readonly PlanNode[];
  readonly edges: readonly PlanEdgeInput[];
}

export interface PlanIssue {
  readonly code: string;
  readonly nodeId?: string;
  readonly message: string;
}

export interface CompiledPlan {
  readonly version: number;
  readonly entry: string;
  readonly nodes: ReadonlyMap<string, PlanNode>;
  readonly outgoing: ReadonlyMap<string, readonly PlanEdge[]>;
  readonly incoming: ReadonlyMap<string, readonly PlanEdge[]>;
  readonly ends: readonly string[];
  /** Topological order, so the runner can instantiate nodes in a stable sequence. */
  readonly order: readonly string[];
  readonly depth: number;
}

export type PlanValidation =
  | { readonly ok: true; readonly plan: CompiledPlan }
  | { readonly ok: false; readonly issues: readonly PlanIssue[] };

export type NodeStatus = 'PENDING' | 'READY' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';

export const PLAN_MAX_NODES = 200;
export const PLAN_MAX_DEPTH = 3;

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const ZONE_PATTERN = /^(zone|ext|edge)\.[a-z0-9][a-z0-9._-]{0,63}$/;
const CONDITION_PATTERN = /^[A-Za-z0-9_.:-]{1,32}$/;
const DURATION_PATTERN = /^PT\d+(?:\.\d+)?[SMH]$/;

function issue(code: string, message: string, nodeId?: string): PlanIssue {
  return nodeId === undefined ? { code, message } : { code, message, nodeId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeEdge(raw: unknown): PlanEdge | null {
  if (Array.isArray(raw)) {
    if (raw.length !== 3) return null;
    const [from, condition, to] = raw;
    if (typeof from !== 'string' || typeof condition !== 'string' || typeof to !== 'string') {
      return null;
    }
    return { from, condition, to };
  }
  if (!isRecord(raw)) return null;
  const { from, condition, to } = raw;
  if (typeof from !== 'string' || typeof condition !== 'string' || typeof to !== 'string') {
    return null;
  }
  return { from, condition, to };
}

function asGraph(raw: unknown): PlanGraph | null {
  if (!isRecord(raw)) return null;
  const { version, entry, nodes, edges } = raw;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  if (typeof entry !== 'string' || entry.length === 0) return null;
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return null;
  // Shape already checked; the deep checks live in compilePlan so they can report issues.
  return { version, entry, nodes: nodes as PlanNode[], edges: edges as PlanEdgeInput[] };
}

/**
 * Validates a plan graph and, when valid, returns the compiled form the runner uses.
 *
 * `depth` counts inline subflows: a subflow node carries its own graph, and §04.3
 * refuses nesting deeper than 3.
 */
export function compilePlan(raw: unknown, depth = 1): PlanValidation {
  const issues: PlanIssue[] = [];
  const graph = asGraph(raw);
  if (graph === null) {
    return {
      ok: false,
      issues: [issue('PLAN_SHAPE_INVALID', 'a plan needs version>=1, entry, nodes[] and edges[]')],
    };
  }
  if (depth > PLAN_MAX_DEPTH) {
    return {
      ok: false,
      issues: [issue('PLAN_NESTING_TOO_DEEP', `inline subflows nest at most ${PLAN_MAX_DEPTH} deep`)],
    };
  }
  if (graph.nodes.length === 0) {
    issues.push(issue('PLAN_EMPTY', 'a plan needs at least one node'));
  }
  if (graph.nodes.length > PLAN_MAX_NODES) {
    issues.push(
      issue('PLAN_TOO_LARGE', `a plan holds at most ${PLAN_MAX_NODES} nodes, got ${graph.nodes.length}`),
    );
  }

  const nodes = new Map<string, PlanNode>();
  for (const rawNode of graph.nodes) {
    if (!isRecord(rawNode)) {
      issues.push(issue('NODE_SHAPE_INVALID', 'every node must be an object'));
      continue;
    }
    const { id, kind } = rawNode;
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      issues.push(issue('NODE_ID_INVALID', `bad node id: ${String(id)}`));
      continue;
    }
    if (nodes.has(id)) {
      issues.push(issue('NODE_DUPLICATE', `duplicate node id: ${id}`, id));
      continue;
    }
    if (typeof kind !== 'string' || !(PLAN_NODE_KINDS as readonly string[]).includes(kind)) {
      issues.push(issue('NODE_KIND_UNKNOWN', `unknown node kind: ${String(kind)}`, id));
      continue;
    }
    nodes.set(id, rawNode as unknown as PlanNode);
  }

  const outgoing = new Map<string, PlanEdge[]>();
  const incoming = new Map<string, PlanEdge[]>();
  for (const id of nodes.keys()) {
    outgoing.set(id, []);
    incoming.set(id, []);
  }
  for (const rawEdge of graph.edges) {
    const edge = normalizeEdge(rawEdge);
    if (edge === null) {
      issues.push(issue('EDGE_SHAPE_INVALID', 'edges are [from, condition, to] or {from,condition,to}'));
      continue;
    }
    if (!CONDITION_PATTERN.test(edge.condition)) {
      issues.push(
        issue('EDGE_CONDITION_INVALID', `bad edge condition: ${edge.condition}`, edge.from),
      );
      continue;
    }
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) {
      issues.push(
        issue(
          'EDGE_TARGET_MISSING',
          `edge ${edge.from} -[${edge.condition}]-> ${edge.to} names an unknown node`,
        ),
      );
      continue;
    }
    outgoing.get(edge.from)!.push(edge);
    incoming.get(edge.to)!.push(edge);
  }

  if (!nodes.has(graph.entry)) {
    issues.push(issue('ENTRY_MISSING', `entry node ${graph.entry} does not exist`));
  } else {
    if ((incoming.get(graph.entry) ?? []).length > 0) {
      issues.push(
        issue('ENTRY_NOT_UNIQUE', 'the entry node must have no incoming edge', graph.entry),
      );
    }
    for (const [id, edges] of incoming) {
      if (id !== graph.entry && edges.length === 0) {
        issues.push(issue('NODE_ORPHANED', `node ${id} has no incoming edge`, id));
      }
    }
  }

  for (const [id, node] of nodes) {
    const outs = outgoing.get(id) ?? [];
    const ins = incoming.get(id) ?? [];
    if (node.kind === 'END') {
      if (outs.length > 0) {
        issues.push(issue('END_HAS_SUCCESSOR', 'an END node finishes the run', id));
      }
      if (!node.result || !['SUCCESS', 'FAILURE', 'NEEDS_REVIEW'].includes(node.result)) {
        issues.push(issue('END_RESULT_MISSING', 'an END node names its result', id));
      }
      continue;
    }
    if (outs.length === 0) {
      issues.push(issue('NODE_NO_EXIT', `node ${id} has no outgoing edge (no failure exit)`, id));
    }
    switch (node.kind) {
      case 'TASK':
        if (!node.zone || !ZONE_PATTERN.test(node.zone)) {
          issues.push(issue('TASK_ZONE_INVALID', 'a TASK names its target zone', id));
        }
        if (!node.accept) {
          issues.push(issue('TASK_ACCEPT_MISSING', 'a TASK names what counts as done', id));
        }
        break;
      case 'SUBFLOW':
        if (!node.plan) {
          issues.push(
            issue('SUBFLOW_PLAN_MISSING', 'a SUBFLOW carries its graph inline (planRef is not supported yet)', id),
          );
        } else {
          const nested = compilePlan(node.plan, depth + 1);
          if (!nested.ok) {
            for (const nestedIssue of nested.issues) {
              issues.push({ ...nestedIssue, message: `[${id}] ${nestedIssue.message}` });
            }
          }
        }
        break;
      case 'DECIDE':
        if (!node.expr || !isRecord(node.expr)) {
          issues.push(issue('DECIDE_EXPR_MISSING', 'a DECIDE carries a typed comparison', id));
        } else {
          const { op, left } = node.expr;
          if (typeof op !== 'string' || !(COMPARE_OPS as readonly string[]).includes(op)) {
            issues.push(issue('DECIDE_OP_UNSUPPORTED', `unsupported compare op: ${String(op)}`, id));
          }
          if (typeof left !== 'string' || left.length === 0) {
            issues.push(issue('DECIDE_LEFT_MISSING', 'a DECIDE compares a named value', id));
          }
        }
        if (!outs.some((edge) => edge.condition === 'default' || edge.condition === 'else')) {
          issues.push(issue('DECIDE_NO_DEFAULT', 'a DECIDE needs a default exit', id));
        }
        break;
      case 'FORK':
      case 'JOIN':
        if (!node.mode || !['ALL', 'ANY', 'QUORUM'].includes(node.mode)) {
          issues.push(issue('GATE_MODE_INVALID', `${node.kind} names its join mode`, id));
        }
        if (node.mode === 'QUORUM') {
          const limit = node.kind === 'FORK' ? outs.length : ins.length;
          if (!Number.isInteger(node.quorum) || (node.quorum ?? 0) < 1 || (node.quorum ?? 0) > limit) {
            issues.push(
              issue('GATE_QUORUM_INVALID', `QUORUM must be 1..${limit} here, got ${String(node.quorum)}`, id),
            );
          }
        }
        break;
      case 'WAIT':
        if (!node.timeout || !DURATION_PATTERN.test(node.timeout)) {
          issues.push(issue('WAIT_TIMEOUT_MISSING', 'a WAIT names its resume deadline (PT30M)', id));
        }
        break;
      case 'APPROVAL':
        if (!node.approverRule) {
          issues.push(issue('APPROVAL_RULE_MISSING', 'an APPROVAL names who may decide', id));
        }
        break;
      case 'VERIFY':
        if (!node.accept) {
          issues.push(issue('VERIFY_ACCEPT_MISSING', 'a VERIFY names the evidence it accepts', id));
        }
        break;
      case 'NOTIFY':
        if (!node.template) {
          issues.push(issue('NOTIFY_TEMPLATE_MISSING', 'a NOTIFY names its template', id));
        }
        break;
      case 'COMPENSATE':
        if (!node.zone || !ZONE_PATTERN.test(node.zone)) {
          issues.push(issue('COMPENSATE_ZONE_INVALID', 'a COMPENSATE names the zone it acts in', id));
        }
        break;
      default:
        break;
    }
  }

  // Reachability + cycle detection in one pass: Kahn's algorithm only visits nodes
  // reachable from the entry, so leftovers are either orphans or inside a cycle.
  const inDegree = new Map<string, number>();
  for (const [id, edges] of incoming) inDegree.set(id, edges.length);
  const queue: string[] = [];
  if (nodes.has(graph.entry) && (inDegree.get(graph.entry) ?? 0) === 0) queue.push(graph.entry);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const edge of outgoing.get(id) ?? []) {
      const left = (inDegree.get(edge.to) ?? 0) - 1;
      inDegree.set(edge.to, left);
      if (left === 0) queue.push(edge.to);
    }
  }
  if (order.length !== nodes.size) {
    const stuck = [...nodes.keys()].filter((id) => !order.includes(id));
    const inCycle = stuck.filter((id) => (incoming.get(id) ?? []).length > 0);
    if (inCycle.length > 0) {
      issues.push(issue('PLAN_HAS_CYCLE', `nodes form a cycle: ${inCycle.join(', ')}`));
    } else {
      issues.push(issue('PLAN_NOT_CONNECTED', `nodes unreachable from entry: ${stuck.join(', ')}`));
    }
  }

  const ends = [...nodes.values()].filter((node) => node.kind === 'END').map((node) => node.id);
  if (ends.length === 0) {
    issues.push(issue('PLAN_NO_END', 'a plan needs at least one END'));
  }

  if (issues.length > 0 || !nodes.has(graph.entry)) {
    return { ok: false, issues };
  }
  return {
    ok: true,
    plan: {
      version: graph.version,
      entry: graph.entry,
      nodes: nodes as ReadonlyMap<string, PlanNode>,
      outgoing: outgoing as ReadonlyMap<string, readonly PlanEdge[]>,
      incoming: incoming as ReadonlyMap<string, readonly PlanEdge[]>,
      ends,
      order,
      depth,
    },
  };
}

/** Every node starts PENDING except the entry, which is READY. */
export function initialNodeStates(plan: CompiledPlan): Map<string, NodeStatus> {
  const states = new Map<string, NodeStatus>();
  for (const id of plan.order) states.set(id, id === plan.entry ? 'READY' : 'PENDING');
  return states;
}

/**
 * Whether a finished node satisfies an edge's condition.
 *
 * Only the terminal states enable an edge: an edge never fires from a node that has
 * not finished. `ok`/`ready`/`default` follow success, `error`/`fail` follow failure.
 * Named outcomes — a WAIT that timed out, a DECIDE branch — travel through `chosen`,
 * so "failed because the 30-minute wait expired" takes the `timeout` exit while a
 * plain error takes `error`.
 */
export function conditionSatisfied(
  condition: string,
  status: NodeStatus,
  chosen?: readonly string[],
): boolean {
  if (status === 'SUCCEEDED') {
    if (condition === 'ok' || condition === 'ready' || condition === 'success') return true;
    if (condition === 'default' || condition === 'else') return true;
    return chosen?.includes(condition) ?? false;
  }
  if (status === 'FAILED') {
    if (condition === 'error' || condition === 'fail' || condition === 'failure') return true;
    return chosen?.includes(condition) ?? false;
  }
  return false;
}

/**
 * Nodes that may start now: PENDING nodes with at least one satisfied incoming edge.
 */
export function nextReadyNodes(
  plan: CompiledPlan,
  states: ReadonlyMap<string, NodeStatus>,
  chosenByNode: ReadonlyMap<string, readonly string[]> = new Map(),
): string[] {
  const ready: string[] = [];
  for (const [id, status] of states) {
    if (status !== 'PENDING') continue;
    const incoming = plan.incoming.get(id) ?? [];
    const enabled = incoming.some((edge) =>
      conditionSatisfied(
        edge.condition,
        states.get(edge.from) ?? 'PENDING',
        chosenByNode.get(edge.from),
      ),
    );
    if (enabled) ready.push(id);
  }
  return ready.sort((a, b) => a.localeCompare(b));
}

/**
 * A run is over when no node is running and no pending node can still be enabled.
 *
 * A branched plan leaves the untaken branch's nodes PENDING forever; requiring every
 * node to be terminal would report a finished run as still running. Instead the
 * helper computes which PENDING nodes are still "live" — reachable from a node that
 * could still start — and only those keep the run open.
 */
export function isRunFinished(
  plan: CompiledPlan,
  states: ReadonlyMap<string, NodeStatus>,
): boolean {
  const live = new Set<string>();
  for (const [id, status] of states) {
    if (status === 'READY' || status === 'RUNNING') live.add(id);
  }
  let grown = true;
  while (grown) {
    grown = false;
    for (const [id, status] of states) {
      if (status !== 'PENDING' || live.has(id)) continue;
      const incoming = plan.incoming.get(id) ?? [];
      /*
       * A pending node stays live when either:
       *   * a live predecessor may still finish and enable it, or
       *   * an edge into it is already satisfied by a terminal predecessor — in which
       *     case it is next-ready and the runner has simply not marked it READY yet.
       */
      const reachable = incoming.some((edge) => live.has(edge.from));
      const satisfied = incoming.some((edge) =>
        conditionSatisfied(edge.condition, states.get(edge.from) ?? 'PENDING'),
      );
      if (reachable || satisfied) {
        live.add(id);
        grown = true;
      }
    }
  }
  return live.size === 0;
}

/** RUNNING / SUCCEEDED / FAILED for a run, based on which END nodes were reached. */
export function runOutcome(
  plan: CompiledPlan,
  states: ReadonlyMap<string, NodeStatus>,
): 'RUNNING' | 'SUCCEEDED' | 'FAILED' {
  if (!isRunFinished(plan, states)) return 'RUNNING';
  const reached = plan.ends.filter((id) => states.get(id) === 'SUCCEEDED');
  const success = reached.some((id) => plan.nodes.get(id)?.result === 'SUCCESS');
  return success ? 'SUCCEEDED' : 'FAILED';
}
