import type {
  ProtocolType,
  ThinkingCapability,
  ThinkingGear,
  ThinkingProfile,
} from '@ai-town/shared-types';
import type { ChatMessage, ThinkingMappingResult } from './types.js';

export const STANDARD_THINKING_GEARS: readonly ThinkingGear[] = [
  'off',
  'low',
  'medium',
  'high',
  'max',
];

export const TOKEN_BUDGET_BY_GEAR: Readonly<Record<Exclude<ThinkingGear, 'off'>, number>> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  max: 32768,
};

function gearIndex(gear: ThinkingGear): number {
  return STANDARD_THINKING_GEARS.indexOf(gear);
}

export function downgradeThinkingGear(gear: ThinkingGear): ThinkingGear {
  const idx = gearIndex(gear);
  if (idx <= 0) return 'off';
  return STANDARD_THINKING_GEARS[idx - 1] ?? 'off';
}

function toOpenAiEffort(gear: Exclude<ThinkingGear, 'off'>): 'low' | 'medium' | 'high' {
  if (gear === 'low') return 'low';
  if (gear === 'medium') return 'medium';
  return 'high';
}

function resolveAllowedGears(
  capability: ThinkingCapability,
  supported: readonly ThinkingGear[],
): ThinkingGear[] {
  const valid = supported.filter((g): g is ThinkingGear => STANDARD_THINKING_GEARS.includes(g));
  if (capability === 'NONE') {
    return ['off'];
  }
  if (capability === 'ALWAYS_ON') {
    const nonOff = valid.filter((g) => g !== 'off');
    return nonOff.length > 0 ? nonOff : ['medium'];
  }
  if (capability === 'BINARY_SWITCH') {
    const nonOff = valid.filter((g) => g !== 'off');
    const onGear = nonOff[0] ?? 'medium';
    return ['off', onGear];
  }
  return valid.length > 0 ? valid : [...STANDARD_THINKING_GEARS];
}

function clampToNearestGear(
  requested: ThinkingGear,
  allowed: readonly ThinkingGear[],
): { gear: ThinkingGear; clamped: boolean } {
  if (allowed.includes(requested)) {
    return { gear: requested, clamped: false };
  }
  const reqIdx = gearIndex(requested);
  let best = allowed[0] ?? 'off';
  let bestDist = Math.abs(gearIndex(best) - reqIdx);
  for (let i = 1; i < allowed.length; i++) {
    const candidate = allowed[i]!;
    const dist = Math.abs(gearIndex(candidate) - reqIdx);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return { gear: best, clamped: true };
}

/**
 * Maps a requested standard 5-gear thinking level onto protocol-specific payload parameters,
 * clamping unsupported gears to the nearest supported gear and stripping fields for NONE.
 */
export function mapThinkingParams(
  protocol: ProtocolType,
  profile: ThinkingProfile,
  requestedGear: ThinkingGear,
): ThinkingMappingResult {
  const capability = profile.thinking_capability;
  if (capability === 'NONE') {
    return {
      capability,
      requestedGear,
      effectiveGear: 'off',
      clamped: requestedGear !== 'off',
      budgetTokens: null,
      stripTemperature: false,
      params: {},
      profileUsed: profile,
    };
  }

  const allowed = resolveAllowedGears(capability, profile.supported_thinking_gears);
  const { gear: effectiveGear, clamped } = clampToNearestGear(requestedGear, allowed);

  if (effectiveGear === 'off') {
    return {
      capability,
      requestedGear,
      effectiveGear: 'off',
      clamped,
      budgetTokens: null,
      stripTemperature: false,
      params: {},
      profileUsed: profile,
    };
  }

  const budgetTokens = TOKEN_BUDGET_BY_GEAR[effectiveGear];
  const needsBudget =
    capability === 'TOKEN_BUDGET' || protocol === 'ANTHROPIC' || protocol === 'GEMINI';

  let params: Record<string, unknown>;
  let stripTemperature = false;

  switch (protocol) {
    case 'OPENAI_COMPAT':
      params = { reasoning_effort: toOpenAiEffort(effectiveGear) };
      break;
    case 'OPENAI_RESPONSES':
      params = { reasoning: { effort: toOpenAiEffort(effectiveGear) } };
      break;
    case 'ANTHROPIC':
      params = { thinking: { type: 'enabled', budget_tokens: budgetTokens } };
      stripTemperature = true;
      break;
    case 'GEMINI':
      params = { thinkingConfig: { thinkingBudget: budgetTokens } };
      break;
  }

  return {
    capability,
    requestedGear,
    effectiveGear,
    clamped,
    budgetTokens: needsBudget ? budgetTokens : null,
    stripTemperature,
    params,
    profileUsed: profile,
  };
}

/**
 * Preserves or strips multi-turn reasoning_content / thinking_blocks on outgoing messages
 * according to the model's preserve_reasoning_field capability flag.
 */
export function prepareMessagesForTurn(
  messages: readonly ChatMessage[],
  preserveReasoningField: boolean,
): ChatMessage[] {
  return messages.map((msg) => {
    const copy: ChatMessage = {
      role: msg.role,
      content: msg.content,
    };
    if (msg.name !== undefined) copy.name = msg.name;
    if (msg.tool_call_id !== undefined) copy.tool_call_id = msg.tool_call_id;
    if (msg.tool_calls !== undefined) copy.tool_calls = msg.tool_calls.map((tc) => ({ ...tc, function: { ...tc.function } }));
    if (preserveReasoningField) {
      if (msg.reasoning_content !== undefined) copy.reasoning_content = msg.reasoning_content;
      if (msg.thinking_blocks !== undefined) copy.thinking_blocks = msg.thinking_blocks.map((b) => ({ ...b }));
    }
    return copy;
  });
}

const THINKING_PARAM_TOKEN_RE =
  /\b(reasoning_effort|enable_thinking|thinking_budget|thinkingconfig|thinkingbudget|budget_tokens|reasoning_content|max_reasoning_tokens|reasoning\.effort|thinking\.type|thinking\.budget_tokens)\b/i;

const GENERIC_THINKING_REJECT_RE =
  /(unsupported|unknown|unrecognized|invalid|forbidden|not allowed|not supported|does not support|cannot be used|extra inputs are not permitted).*?(thinking|reasoning|temperature)/i;

const NON_THINKING_400_RE =
  /(context[_ ]length|maximum context|invalid[_ ]model|model[_ ]not[_ ]found|rate[_ ]limit|quota)/i;

/**
 * Detects HTTP 400 parameter rejection errors related to thinking/reasoning parameters
 * so ModelRouter can retry within 200ms with stripped parameters and update DB profile.
 */
export function isThinkingParamError(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  if (THINKING_PARAM_TOKEN_RE.test(bodyText)) return true;
  if (NON_THINKING_400_RE.test(bodyText)) return false;
  return GENERIC_THINKING_REJECT_RE.test(bodyText);
}

export function isReasoningMessageFieldError(bodyText: string): boolean {
  return /\b(reasoning_content|thinking_blocks|redacted_thinking)\b/i.test(bodyText);
}
