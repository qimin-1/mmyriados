/**
 * Tools that cannot run without a task in flight.
 *
 * A patrol wake has no task, and the dispatcher used to fill the hole with
 * `taskId: ''` — which reached `task_checkpoints.task_id` and `tasks.parent_task_id`
 * (both `uuid`) and failed the whole call. This set is the allowlist of tools that
 * must refuse instead.
 */
export const TASK_REQUIRED: ReadonlySet<string> = new Set([
  'core_memory_append',
  'core_memory_replace',
  'save_depot_artifact',
  'grant_reserve_quota',
  'register_async_job',
  'request_human_screen_assist',
]);

/**
 * Tools that only read state.
 *
 * Everything outside this set changes something — a file, a row, a schedule, a
 * lease, a budget — so the dispatcher refuses it while the town is stopped.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'peek_town_context',
  'read_log_slice',
  'browse_archive_tree',
  'list_my_schedules',
  'inspect_state_probe',
  'inspect_terminal_tail',
  'inspect_workspace_diff',
]);
