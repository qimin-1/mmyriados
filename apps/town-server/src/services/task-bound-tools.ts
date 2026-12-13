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
