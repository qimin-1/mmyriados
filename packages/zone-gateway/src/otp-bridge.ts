/**
 * Verification-code hand-off from the perception zone to a waiting task.
 *
 * A code is only delivered while `otp_grant_until > NOW()` on a task that is
 * currently in `SUSPENDED_HUMAN_ASSIST`. Everything else falls through to the
 * sentinel, so an unexpected SMS can never leak into a privileged flow.
 */
import type { DbPoolLike } from './gateway-guards.js';

export interface OtpBridgeResult {
  delivered: boolean;
  taskId?: string;
  /** Why nothing was delivered; useful for tests and audit. */
  reason?: 'NO_OPEN_GRANT' | 'NOT_A_CODE' | 'NO_DEVICE_ZONE';
}

/** Narrow, provider-agnostic code extraction. */
const CODE_PATTERN = /\b(\d{4,8})\b/;

export function looksLikeOtp(text: string): string | null {
  // Require at least one keyword so ordinary numbers (amounts, tracking ids) do
  // not get mistaken for a verification code.
  const keyword = /(验证码|校验码|动态码|verification code|otp|passcode|code)/i;
  if (!keyword.test(text)) return null;
  const match = CODE_PATTERN.exec(text);
  return match ? match[1]! : null;
}

/**
 * Deliver a code to the single task holding an open grant.
 *
 * Uses `FOR UPDATE SKIP LOCKED` so two concurrent SMS deliveries cannot both
 * claim the same task.
 */
export async function deliverOtp(input: {
  pool: DbPoolLike;
  text: string;
  deviceId: string;
  now?: () => Date;
}): Promise<OtpBridgeResult> {
  const code = looksLikeOtp(input.text);
  if (!code) return { delivered: false, reason: 'NOT_A_CODE' };

  const client = await input.pool.connect();
  try {
    await client.query('BEGIN');

    const grant = await client.query(
      `SELECT task_id
         FROM tasks
        WHERE status = 'SUSPENDED_HUMAN_ASSIST'
          AND otp_grant_until IS NOT NULL
          AND otp_grant_until > NOW()
        ORDER BY otp_grant_until ASC
        LIMIT 1
          FOR UPDATE SKIP LOCKED`,
    );

    const row = grant.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { delivered: false, reason: 'NO_OPEN_GRANT' };
    }

    const taskId = String(row['task_id']);

    // Stored on the task itself: the worker reads it from its checkpoint, and the
    // value disappears with the task rather than lingering in a shared table.
    await client.query(
      `UPDATE tasks
          SET objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                               || jsonb_build_object('otpDelivery', $2::jsonb)
        WHERE task_id = $1`,
      [
        taskId,
        JSON.stringify({
          code,
          deviceId: input.deviceId,
          deliveredAt: (input.now ? input.now() : new Date()).toISOString(),
        }),
      ],
    );

    await client.query('COMMIT');
    return { delivered: true, taskId };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    // `release` is optional on the pool port.
    client.release?.();
  }
}

/**
 * Close every expired grant.
 *
 * Called by the ticker so a suspended task cannot keep accepting codes after its
 * window has passed.
 */
export async function expireOtpGrants(pool: DbPoolLike): Promise<number> {
  const res = await pool.query(
    `UPDATE tasks
        SET otp_grant_until = NULL
      WHERE otp_grant_until IS NOT NULL
        AND otp_grant_until <= NOW()`,
  );
  return res.rowCount ?? 0;
}
