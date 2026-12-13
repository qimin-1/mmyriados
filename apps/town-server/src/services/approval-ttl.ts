/**
 * How long a fresh approval may still be decided (F17).
 *
 * One place, so all six approval writers agree. The deadline is a *decision* window,
 * not a reminder: a PENDING row past it cannot be approved any more, because the
 * situation the operator would have judged has moved on. `null` means "no expiry",
 * which stays available deliberately for a long-lived decision item.
 */
export const APPROVAL_TTL_MINUTES = 12 * 60;

/** The `expires_at` a new approval should carry, or null for "never expires". */
export function approvalExpiresAt(ttlMinutes: number = APPROVAL_TTL_MINUTES): Date | null {
  if (ttlMinutes <= 0) return null;
  return new Date(Date.now() + ttlMinutes * 60_000);
}
