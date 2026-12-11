/**
 * Where a settled task's memory goes, by role.
 *
 * Measured on the deployment: `agent:worker-1` held 67 fragments and `mem:mayor:global`
 * held 0. Every role ran the same `extractAndApply`, so a worker's one-off debugging
 * chatter went into factual memory while the mayor — the one role whose decisions span
 * zones — never wrote a fact at all.
 *
 * The split is the one the spec asks for:
 *
 *   * `MAYOR` and `ZONE_MANAGER` / `MINISTRY_DIRECTOR` produce cross-zone decisions, user
 *     preferences and global facts. Those are what `mem:` namespaces are for.
 *   * `WORKER_NPC` produces task summaries and personal technique. Those belong on the
 *     agent and in its dossier, and feeding them into the fact store is what turned one
 *     worker into 67 rows.
 */

/** Roles whose settled work is worth turning into town-level facts. */
const FACT_EXTRACTING_ROLES: ReadonlySet<string> = new Set([
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
]);

/** True when this role's settlement should run the fact extractor. */
export function shouldExtractFacts(role: string): boolean {
  return FACT_EXTRACTING_ROLES.has(role);
}

/**
 * The memory namespace a role's facts land in.
 *
 * Delegates to the existing `memoryNamespaceFor` shape: `mem:mayor:global`,
 * `mem:mgr:<zone>` and `agent:<id>`. Kept as a separate predicate rather than changing that
 * function so the namespace rules stay in one place.
 */
export function describeMemoryRouting(input: {
  readonly role: string;
  readonly agentId: string;
  readonly zoneId: string;
}): 'town-facts' | 'worker-notes' {
  return shouldExtractFacts(input.role) ? 'town-facts' : 'worker-notes';
}

/**
 * The line appended to a worker's own note, instead of a fact.
 *
 * A worker's settlement already writes a checkpoint summary containing what it did; this is
 * the part worth keeping after the task is closed — the technique, stated once, in the shape
 * a later task can match on. It is written to `agent:<id>` deliberately: that is the
 * worker's own notebook, not the town's memory.
 */
export function workerNoteFrom(taskTitle: string, replyText: string): string {
  const title = taskTitle.trim().slice(0, 120);
  const conclusion = replyText.trim().slice(0, 600);
  return `task: ${title}\napproach: ${conclusion}`;
}

/** The namespace a role's facts belong in. */
export function factNamespaceFor(role: string, zoneId: string): string {
  return role === 'MAYOR' ? 'mem:mayor:global' : 'mem:mgr:' + zoneId;
}

/**
 * Durable memory from one management conversation turn.
 *
 * Nothing on the chat route ever extracted a fact: two real SIDEBAND turns with the mayor
 * left `mem:mayor:global` at 0, so the channel the spec names for user preferences and
 * cross-zone decisions contributed nothing durable.
 *
 * Fire-and-forget by design — the owner must not wait on a second model call to see a reply,
 * and a failed extraction must never fail the chat. Workers are excluded: their settlement
 * path writes a personal note instead, and feeding chat chatter into the fact store is what
 * produced 67 fragments under one worker.
 */
export function rememberFromConversation(
  extractor: {
    extractAndApply(args: { namespace: string; conversationExcerpt: string }): Promise<unknown>;
  },
  agent: Record<string, unknown>,
  ownerText: string,
  replyText: string,
): void {
  const role = String(agent['role'] ?? '');
  if (!shouldExtractFacts(role)) return;
  const namespace = factNamespaceFor(role, String(agent['current_zone_id'] ?? ''));
  void extractor
    .extractAndApply({
      namespace,
      conversationExcerpt:
        ('主人：' + ownerText).slice(0, 800) + ('\n你：' + replyText).slice(0, 1200),
    })
    .catch(() => undefined);
}
