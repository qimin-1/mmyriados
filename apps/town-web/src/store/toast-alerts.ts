/**
 * Alerts that deserve a toast in the HUD.
 *
 * Kept out of the store because the list is a UI decision that grows with every
 * backend alert, and the store is already at the 800-line rail. The store keeps
 * only the decision of *how* to show one.
 *
 * Each entry is here because the owner can do something about it:
 *   - TOAST_ERROR             a task failed and entered healing
 *   - TOAST_WARNING           a subsystem degraded but the town is still up
 *   - TOAST_INFO              something finished that the owner started
 *   - QUOTA_THRESHOLD_HIT     a ledger crossed 75% / 100%
 *   - APPROVAL_REQUIRED       an approval row is waiting
 *   - HUMAN_SCREEN_ASSIST     a worker is blocked on a captcha or payment
 *   - QUOTA_SOFT_STOP         a task parked because its budget ran out
 *   - QUOTA_BURST_TRIPPED     the 5-minute breaker stopped the town
 *   - MODEL_FALLBACK_WARNING  an agent lost its pinned model
 *   - MODEL_UNAVAILABLE       a build parked: no routable model (check the vault)
 *   - QUOTA_INSPECTION_REQUESTED  a task hit the reserve ceiling; a supervisor decides
 *   - NEXUS_DEGRADED          the causal graph could not verify an endpoint
 *   - PERCEPTION_ALERT_ESCALATED  an untrusted sensor alert needs a human judgement
 */
export const TOAST_ALERT_TYPES: ReadonlySet<string> = new Set([
  'TOAST_ERROR',
  /*
   * `TOAST_WARNING` and `TOAST_INFO` were emitted from eight places — a failed
   * graph link, an embedding reindex that could not run, a backup that did not
   * write, a degraded cascade — and the console dropped every one of them because
   * only the ERROR variant was listed here. A warning the owner never sees is the
   * same as no warning.
   */
  'TOAST_WARNING',
  'TOAST_INFO',
  'QUOTA_THRESHOLD_HIT',
  'APPROVAL_REQUIRED',
  'HUMAN_SCREEN_ASSIST',
  'QUOTA_SOFT_STOP',
  'QUOTA_BURST_TRIPPED',
  'MODEL_FALLBACK_WARNING',
  'MODEL_UNAVAILABLE',
  'QUOTA_INSPECTION_REQUESTED',
  'NEXUS_DEGRADED',
  'PERCEPTION_ALERT_ESCALATED',
]);

/** Alerts that block work until someone acts, so they read as errors rather than warnings. */
const BLOCKING_ALERT_TYPES: ReadonlySet<string> = new Set([
  'TOAST_ERROR',
  'HUMAN_SCREEN_ASSIST',
  'QUOTA_BURST_TRIPPED',
  /* Nothing proceeds until the owner configures a model. */
  'MODEL_UNAVAILABLE',
]);

export function isToastAlert(type: string): boolean {
  return TOAST_ALERT_TYPES.has(type);
}

export function isBlockingAlert(type: string): boolean {
  return BLOCKING_ALERT_TYPES.has(type);
}

/**
 * The line shown in a toast.
 *
 * Alerts name their detail `reason`; older frames use `message`. Falling through
 * to a generic string is deliberate — a toast with no detail still tells the
 * owner something happened, which beats dropping the frame.
 */
export function alertMessage(payload: Record<string, unknown>): string {
  return String(payload['message'] ?? payload['reason'] ?? '系统事件告警');
}
