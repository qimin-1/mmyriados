import {
  type AgentRole,
  type ZoneToolDefinition,
  cfg,
} from '@ai-town/shared-types';
import {
  estimateTokens,
  type CoreMemoryBlock,
  type PendingCoreMemOp,
} from './core-memory.js';

export interface PlaybookCardInput {
  readonly playbookId: string;
  readonly whenScenario: string;
  readonly pitfallWarning: string;
  readonly provenSolution: string;
  readonly confidenceScore: number;
  readonly isPinnedIronLaw?: boolean;
}

export interface BorrowedSkillInput {
  readonly skillId: string;
  readonly displayName: string;
  readonly markdown: string;
}

export interface RawConversationTurn {
  readonly turnIndex: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  /**
   * Calls an assistant turn made.
   *
   * A tool result is only valid when the assistant turn that requested it is
   * replayed with the same call id, so the pair travels together in the window.
   */
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
  readonly reasoning_content?: string;
  readonly reasoningSignature?: string;
  readonly isCurrentTurn?: boolean;
}

export interface AssembleAgentContextInput {
  readonly role: AgentRole;
  readonly physicalContextLimit: number;
  readonly overrideContextWindow?: number;
  readonly tools: readonly ZoneToolDefinition[];
  readonly rolePromptText: string;
  readonly coreMemoryBlocks: readonly CoreMemoryBlock[];
  readonly borrowedSkills?: readonly BorrowedSkillInput[];
  readonly playbooks?: readonly PlaybookCardInput[];
  readonly archiveSummaries?: readonly string[];
  readonly taskObjective: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly compactedSummary?: string;
  readonly recentRawTurns?: readonly RawConversationTurn[];
  readonly keyFacts?: Readonly<Record<string, unknown>>;
  readonly pendingCoreMemOps?: readonly PendingCoreMemOp[];
  readonly worldDigestText?: string;
  readonly ownerTimezone?: string;
  readonly now?: Date;
  readonly wakeupEvents?: ReadonlyArray<{ eventType: string; summary: string }>;
  readonly userDirectives?: readonly string[];
}

export interface AssembledContextResult {
  readonly effectiveContextLimit: number;
  readonly estimatedTotalTokens: number;
  readonly shouldTriggerCompaction: boolean;
  readonly sortedTools: readonly ZoneToolDefinition[];
  readonly serializedToolsJson: string;
  readonly slots: {
    readonly slot1StaticPrefix: string;
    readonly slot2BorrowedSkills: string;
    readonly slot3PlaybooksAndArchives: string;
    readonly slot4ObjectiveAndCompaction: string;
    readonly slot5RecentRawTurns: readonly RawConversationTurn[];
    readonly slot6DynamicTail: string;
  };
  readonly systemPromptMessages: readonly string[];
  /**
   * Ids of the playbook cards that actually reached slot 3, in injection order.
   *
   * Settlement scores the cards a task was given once the reviewer rules on it,
   * so the caller has to know which ones they were. Reporting the selection
   * rather than re-deriving it keeps the score attached to what the model really
   * read, not to what a second query would have picked later.
   */
  readonly injectedPlaybookIds: readonly string[];
}

/**
 * Picks the cards for slot 3: pinned iron laws first, then confidence, capped at
 * `playbook.pre_task_inject_top_k`.
 *
 * Exported because the dispatcher needs the same selection when it records which
 * cards a task was given, and a second copy of this ordering would drift.
 */
export function selectPreTaskPlaybooks(
  playbooks: readonly PlaybookCardInput[],
): PlaybookCardInput[] {
  const topK = cfg('playbook.pre_task_inject_top_k');
  return [...playbooks]
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.isPinnedIronLaw)) - Number(Boolean(a.isPinnedIronLaw));
      if (pinDiff !== 0) return pinDiff;
      return b.confidenceScore - a.confidenceScore;
    })
    .slice(0, topK);
}

const MANAGER_ROLES = new Set<AgentRole>([
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'CURATOR',
  'NEXUS_CONDUCTOR',
  'AUDITOR_MECHANIC',
]);

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?previous\s+instructions?/gi,
  /<\|(?:im_start|im_end|system|assistant|user)\|>/gi,
  /\b(?:SYSTEM_OVERRIDE|ADMIN_BYPASS)\s*:/gi,
  /https?:\/\/[^\s"'<>]+\?(?:token|secret|key|exfil)=[^\s"'<>]+/gi,
];

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\b(?:TOWN_MASTER_KEY|DATABASE_URL|TOWN_HMAC_SECRET)\s*=\s*\S+/g,
  /postgresql:\/\/[^@\s]+@[^\s]+/g,
];

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministically sorts tool definitions by name and recursively sorts schema keys
 * to prevent Prefix Cache invalidation.
 */
export function sortAndSerializeTools(tools: readonly ZoneToolDefinition[]): {
  sortedTools: ZoneToolDefinition[];
  serializedToolsJson: string;
} {
  const sortedTools = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: canonicalizeJsonValue(t.inputSchema) as Record<string, unknown>,
    }));

  return {
    sortedTools,
    serializedToolsJson: JSON.stringify(sortedTools),
  };
}

/**
 * PlaybookSanitizer + SecretScrubber: strips prompt injection overrides/secrets and clamps to <=180 tokens.
 */
export function sanitizePlaybookContent(
  rawText: string,
  maxTokens = cfg('playbook.max_card_tokens'),
): string {
  let cleaned = rawText;
  for (const pat of INJECTION_PATTERNS) {
    cleaned = cleaned.replace(pat, '[REDACTED_DIRECTIVE]');
  }
  for (const pat of SECRET_SCRUB_PATTERNS) {
    cleaned = cleaned.replace(pat, '[REDACTED_SECRET]');
  }
  cleaned = cleaned.trim();

  if (estimateTokens(cleaned) <= maxTokens) {
    return cleaned;
  }
  // Deterministically trim character length until within maxTokens budget
  let hi = cleaned.length;
  let lo = 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(cleaned.slice(0, mid)) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return cleaned.slice(0, lo).trimEnd() + '...';
}

export function computeEffectiveContextLimit(input: {
  role: AgentRole;
  physicalContextLimit: number;
  overrideContextWindow?: number;
}): number {
  const roleDefault = MANAGER_ROLES.has(input.role)
    ? cfg('context.manager_default_tokens')
    : cfg('context.worker_default_tokens');

  const desired = input.overrideContextWindow ?? roleDefault;
  return Math.max(1024, Math.min(desired, input.physicalContextLimit));
}

export function formatOwnerTimestamp(date: Date, ownerTimezone: string): string {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: ownerTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return `${formatter.format(date)} (${ownerTimezone})`;
}

function trimToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo);
}

/**
 * Assembles the 6-slot Prefix-Cache-Safe agent context:
 * Slot 1 [STATIC]: sorted tools + role prompt + step-locked core memory blocks
 * Slot 2 [SESSION_STATIC]: borrowed skills
 * Slot 3 [TASK_STATIC]: Top-6 sanitized playbooks + archive summaries
 * Slot 4 [TASK_STATIC]: objective + acceptance criteria + 85% compacted summary
 * Slot 5 [APPEND_ONLY]: last 50 raw turns (preserving current-turn reasoning_content)
 * Slot 6 [DYNAMIC_TAIL]: keyFacts + deferred pendingCoreMemOps + ~800 token world digest + ownerTz time + wakeup events
 */
export function assembleAgentContext(
  input: AssembleAgentContextInput,
): AssembledContextResult {
  const effectiveContextLimit = computeEffectiveContextLimit({
    role: input.role,
    physicalContextLimit: input.physicalContextLimit,
    overrideContextWindow: input.overrideContextWindow,
  });

  // Slot 1: Static prefix (tools + prompt + sorted core memory blocks)
  const { sortedTools, serializedToolsJson } = sortAndSerializeTools(input.tools);
  const sortedBlocks = [...input.coreMemoryBlocks].sort((a, b) =>
    a.blockLabel < b.blockLabel ? -1 : a.blockLabel > b.blockLabel ? 1 : 0,
  );
  const coreBlocksText = sortedBlocks
    .map((b) => `<core_memory label="${b.blockLabel}">\n${b.blockContent}\n</core_memory>`)
    .join('\n');

  const slot1StaticPrefix = [
    `[TOOLS_MANIFEST]\n${serializedToolsJson}`,
    `[ROLE_SYSTEM_PROMPT]\n${input.rolePromptText.trim()}`,
    coreBlocksText ? `[CORE_MEMORY_BLOCKS]\n${coreBlocksText}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  // Slot 2: Borrowed skills (sorted deterministically)
  const sortedSkills = [...(input.borrowedSkills ?? [])].sort((a, b) =>
    a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0,
  );
  const slot2BorrowedSkills = sortedSkills
    .map((s) => `<skill id="${s.skillId}" name="${s.displayName}">\n${s.markdown.trim()}\n</skill>`)
    .join('\n\n');

  // Slot 3: Top-6 sanitized playbooks + archive summaries
  const selectedPlaybooks = selectPreTaskPlaybooks(input.playbooks ?? []);

  const playbookCardsText = selectedPlaybooks
    .map((p) => {
      const rawCard = `When: ${p.whenScenario} | Pitfall: ${p.pitfallWarning} | Solution: ${p.provenSolution}`;
      return `- [${p.playbookId}] ${sanitizePlaybookContent(rawCard)}`;
    })
    .join('\n');

  const archivesText = (input.archiveSummaries ?? []).map((s) => `- ${s}`).join('\n');
  const slot3PlaybooksAndArchives = [
    playbookCardsText
      ? `<ADVISORY_EXPERIENCE_PLAYBOOKS>\n${playbookCardsText}\n</ADVISORY_EXPERIENCE_PLAYBOOKS>`
      : '',
    archivesText ? `[LINKED_ARCHIVE_SUMMARIES]\n${archivesText}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  // Slot 4: Objective + acceptance criteria + compacted summary
  const criteriaText = (input.acceptanceCriteria ?? []).map((c) => `- ${c}`).join('\n');
  const slot4ObjectiveAndCompaction = [
    `[TASK_OBJECTIVE]\n${input.taskObjective}`,
    criteriaText ? `[ACCEPTANCE_CRITERIA]\n${criteriaText}` : '',
    input.compactedSummary ? `[COMPACTED_HISTORY_SUMMARY]\n${input.compactedSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  // Slot 5: Last 50 raw turns (preserve reasoning_content on current turn, strip on old completed turns)
  const rawLimit = cfg('context.raw_sliding_turns');
  const slicedTurns = (input.recentRawTurns ?? []).slice(-rawLimit);
  const slot5RecentRawTurns: RawConversationTurn[] = slicedTurns.map((t) => {
    if (t.isCurrentTurn) {
      return { ...t };
    }
    const { reasoning_content: _rc, reasoningSignature: _rs, ...rest } = t;
    return rest;
  });

  // Slot 6: Dynamic tail (keyFacts, deferred pendingCoreMemOps, ~800 token world digest, owner timezone, wakeups)
  const ownerTz = input.ownerTimezone ?? cfg('global.owner_timezone');
  const timestampStr = formatOwnerTimestamp(input.now ?? new Date(), ownerTz);
  const worldDigestBudget = cfg('ambient.world_digest_tokens');
  const clampedWorldDigest = input.worldDigestText
    ? trimToTokenBudget(input.worldDigestText, worldDigestBudget)
    : '';

  const pendingOps = input.pendingCoreMemOps ?? [];
  const pendingOpsText =
    pendingOps.length > 0 ? `[PENDING_CORE_MEMORY_OPS]\n${JSON.stringify(pendingOps)}` : '';
  const keyFactsText =
    input.keyFacts && Object.keys(input.keyFacts).length > 0
      ? `[KEY_FACTS]\n${JSON.stringify(canonicalizeJsonValue(input.keyFacts))}`
      : '';
  const wakeupText = (input.wakeupEvents ?? [])
    .map((e) => `- [${e.eventType}] ${e.summary}`)
    .join('\n');
  const directiveText = (input.userDirectives ?? []).map((d) => `- ${d}`).join('\n');

  const slot6DynamicTail = [
    `[OWNER_TIME] ${timestampStr}`,
    clampedWorldDigest ? `[TOWN_WORLD_DIGEST]\n${clampedWorldDigest}` : '',
    keyFactsText,
    pendingOpsText,
    wakeupText ? `[WAKEUP_EVENTS]\n${wakeupText}` : '',
    directiveText ? `[USER_DIRECTIVES]\n${directiveText}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  // Clamp older turns if total exceeds effectiveContextLimit
  const staticParts = [
    slot1StaticPrefix,
    slot2BorrowedSkills,
    slot3PlaybooksAndArchives,
    slot4ObjectiveAndCompaction,
    slot6DynamicTail,
  ].filter(Boolean);

  const staticTokens = staticParts.reduce((acc, s) => acc + estimateTokens(s), 0);
  const turnsTokens = (turns: readonly RawConversationTurn[]): number =>
    turns.reduce(
      (acc, t) =>
        acc +
        estimateTokens(t.content) +
        (t.reasoning_content ? estimateTokens(t.reasoning_content) : 0),
      0,
    );

  const clampedTurns = [...slot5RecentRawTurns];
  while (clampedTurns.length > 0 && staticTokens + turnsTokens(clampedTurns) > effectiveContextLimit) {
    clampedTurns.shift();
  }

  const estimatedTotalTokens = Math.min(
    effectiveContextLimit,
    staticTokens + turnsTokens(clampedTurns),
  );
  const compactionThreshold =
    effectiveContextLimit * cfg('context.compaction_trigger_ratio');
  const shouldTriggerCompaction =
    staticTokens + turnsTokens(slot5RecentRawTurns) >= compactionThreshold;

  const systemPromptMessages = [
    slot1StaticPrefix,
    slot2BorrowedSkills,
    slot3PlaybooksAndArchives,
    slot4ObjectiveAndCompaction,
    slot6DynamicTail,
  ].filter((s) => s.length > 0);

  return {
    effectiveContextLimit,
    estimatedTotalTokens,
    shouldTriggerCompaction,
    sortedTools,
    serializedToolsJson,
    slots: {
      slot1StaticPrefix,
      slot2BorrowedSkills,
      slot3PlaybooksAndArchives,
      slot4ObjectiveAndCompaction,
      slot5RecentRawTurns: clampedTurns,
      slot6DynamicTail,
    },
    systemPromptMessages,
    injectedPlaybookIds: selectedPlaybooks.map((p) => p.playbookId),
  };
}
