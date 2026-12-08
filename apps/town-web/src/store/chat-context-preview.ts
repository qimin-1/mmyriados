/**
 * Shape of the SIDEBAND context preview.
 *
 * Lives in its own module because `townStore.ts` sits right at the 800-line
 * architecture rail: the preview type plus its field documentation pushed the
 * store over the limit, and the rail is a hard gate rather than something to
 * relax. The server produces this object, the store holds the latest one, and
 * the chat panel renders it, so a shared type module is where it belongs.
 */
export interface ChatContextPreview {
  /** Whether the agent's persona card reached the prompt, and how big it was. */
  persona: { present: boolean; chars: number; displayName: string; role: string };
  /**
   * Each standing core-memory block with its size. An empty `block_content` is
   * reported as `hasContent: false` rather than hidden, so a slot that exists
   * but has never been written is visibly different from one that was never
   * provisioned.
   */
  memoryBlocks: Array<{ label: string; chars: number; hasContent: boolean }>;
  /** How many prior chat turns were replayed to the model. */
  historyTurns: number;
  /** Where the agent stood when it answered — background, not the topic. */
  snapshot: {
    agentId: string;
    lifecycleState: string;
    currentZoneId: string;
    currentZoneName: string | null;
    activeTaskId: string | null;
    taskStatus: string | null;
    stepSeq: number | null;
  };
  /** Size of the assembled system prompt, in characters. */
  promptChars: number;
  /** Completion budget the turn was given. */
  maxTokens: number;
}
