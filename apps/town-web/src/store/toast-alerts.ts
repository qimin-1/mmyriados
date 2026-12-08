/**
 * Alerts that deserve a toast in the HUD.
 *
 * Kept out of the store because the list is a UI decision that grows with every
 * backend alert, and the store is already at the 800-line rail. The store keeps
 * only the decision of *how* to show one.
 *
 * Each entry is here because the owner can do something about it:
 *   - TOAST_ERROR             a task failed and entered healing
 *   - QUOTA_THRESHOLD_HIT     a ledger crossed 75% / 100%
 *   - APPROVAL_REQUIRED       an approval row is waiting
 *   - HUMAN_SCREEN_ASSIST     a worker is blocked on a captcha or payment
 *   - QUOTA_SOFT_STOP         a task parked because its budget ran out
 *   - QUOTA_BURST_TRIPPED     the 5-minute breaker stopped the town
 *   - MODEL_FALLBACK_WARNING  an agent lost its pinned model
 */
export const TOAST_ALERT_TYPES: ReadonlySet<string> = new Set([
  'TOAST_ERROR',
  'QUOTA_THRESHOLD_HIT',
  'APPROVAL_REQUIRED',
  'HUMAN_SCREEN_ASSIST',
  'QUOTA_SOFT_STOP',
  'QUOTA_BURST_TRIPPED',
  'MODEL_FALLBACK_WARNING',
]);

/** Alerts that block work until someone acts, so they read as errors rather than warnings. */
const BLOCKING_ALERT_TYPES: ReadonlySet<string> = new Set([
  'TOAST_ERROR',
  'HUMAN_SCREEN_ASSIST',
  'QUOTA_BURST_TRIPPED',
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
