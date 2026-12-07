/**
 * Task executor entry point.
 *
 * The executor is split by responsibility; this barrel keeps the original import
 * path (services/task-executor.js) valid for callers and tests.
 *
 *   * executor-lifecycle.ts    - slot ownership, claim/release, healing on error
 *   * executor-loop.ts         - the multi-step tool loop
 *   * executor-context.ts      - the six context slots
 *   * executor-settle.ts       - checkpoint, memory extraction, review routing
 *   * agent-tool-dispatcher.ts - what each tool actually does
 *   * reviewer-runner.ts       - INSPECTION probe + HMAC verdict
 */
export { TaskExecutor, type TaskExecutorDeps } from './executor-lifecycle.js';
export { runToolLoop, type LoopDeps, type LoopOutcome } from './executor-loop.js';
export { runAssembledLoop, assembleLoopDeps, type AssemblyDeps } from './executor-assembly.js';
export { buildStepContext, type ContextInput } from './executor-context.js';
export { settleTaskStep, type SettleInput } from './executor-settle.js';
export { AgentToolDispatcher, type DispatcherDeps } from './agent-tool-dispatcher.js';
export {
  ReviewerRunner,
  roleCanReview,
  type ReviewerRunnerDeps,
  type ReviewOutcome,
} from './reviewer-runner.js';
export { KERNEL_TOOL_DEFINITIONS } from './kernel-tools.js';
export {
  canCallTool,
  toolsForRole,
  UNIVERSAL_TOOLS,
  MANAGEMENT_TOOLS,
  ZONE_TOOLS,
  type KernelToolName,
} from './tool-rbac.js';
export {
  extractZoneTools,
  memoryNamespaceFor,
  normalizeDirectives,
  stepIdempotencyKey,
  rolePromptKey,
  defaultRolePrompt,
  conversationExcerpt,
  rbacRefusal,
  stepCeilingSummary,
  stepStageLabel,
  ROLE_PROMPT_PREFIX,
} from './task-executor-support.js';
export type { TaskIdentityRow, AgentIdentityRow } from './task-executor-repo.js';
