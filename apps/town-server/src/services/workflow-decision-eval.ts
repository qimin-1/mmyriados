import type { CompiledPlan, NodeStatus, PlanNode } from '@ai-town/workflow';

export interface DecisionContext {
  readonly nodes: ReadonlyMap<string, NodeStatus>;
  readonly campaign: { dailyTokenBudget: number | null };
  readonly run: { periodKey: string | null };
}

/** Typed comparison only (§04.3). An unresolvable value takes the default exit, with a reason. */
export function evaluateDecision(
  node: PlanNode,
  context: DecisionContext,
  plan: CompiledPlan,
): { condition: string; value: unknown; reason?: string } {
  const outgoing = plan.outgoing.get(node.id) ?? [];
  if (!node.expr) return { condition: defaultCondition(outgoing), value: null, reason: 'no expression' };
  const resolved = resolvePath(node.expr.left, context);
  if (!resolved.found) {
    return { condition: defaultCondition(outgoing), value: null, reason: `unresolved ${node.expr.left}` };
  }
  const passed = compare(node.expr.op, resolved.value, node.expr.right);
  const wanted = passed ? 'true' : 'false';
  const condition = outgoing.some((edge) => edge.condition === wanted)
    ? wanted
    : defaultCondition(outgoing);
  return { condition, value: passed };
}

function defaultCondition(outgoing: readonly { condition: string }[]): string {
  if (outgoing.some((edge) => edge.condition === 'default')) return 'default';
  if (outgoing.some((edge) => edge.condition === 'else')) return 'else';
  return outgoing[0]?.condition ?? 'default';
}

function resolvePath(path: string, context: DecisionContext): { found: boolean; value: unknown } {
  const segments = path.split('.');
  let current: unknown = context;
  for (const segment of segments) {
    if (typeof current !== 'object' || current === null) return { found: false, value: undefined };
    const record = current as Record<string, unknown>;
    if (!(segment in record)) return { found: false, value: undefined };
    current = record[segment];
  }
  return { found: true, value: current };
}

function compare(op: string, left: unknown, right: unknown): boolean {
  switch (op) {
    case 'eq':
      return left === right;
    case 'neq':
      return left !== right;
    case 'gt':
      return typeof left === 'number' && typeof right === 'number' && left > right;
    case 'gte':
      return typeof left === 'number' && typeof right === 'number' && left >= right;
    case 'lt':
      return typeof left === 'number' && typeof right === 'number' && left < right;
    case 'lte':
      return typeof left === 'number' && typeof right === 'number' && left <= right;
    case 'in':
      return Array.isArray(right) && right.includes(left);
    default:
      return false;
  }
}
