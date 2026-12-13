/**
 * Routes a diagnostic id to the object it actually names (F24).
 *
 * The id shapes are fixed by their producers:
 *   * `task:<uuid>`             — healed through `/api/tasks/:id/heal`
 *   * `zone.<zoneId>.<action>`  — restart/resume by zone id
 *   * `config.<key>`            — a setting: not self-healable, diagnostic only
 *   * `foundry.wish`            — a wish: not self-healable, diagnostic only
 *
 * One capability in its own module: `client.ts` sits on the 800-line rail. The caller
 * supplies `requestJson`, so there is no import cycle.
 */
import { ApiError } from './request.js';

type RequestJson = <T>(path: string, init?: RequestInit) => Promise<T>;

/**
 * Routes a heal action to the object it names.
 *
 * The previous version understood only `task:` and treated everything else as
 * unknown, so every real producer was rejected — the button did nothing at all.
 * The four shapes above are the complete set present in the tree; anything else
 * still reports itself rather than guessing an endpoint.
 */
export function dispatchMechanicHeal(
  requestJson: RequestJson,
  healActionId: string,
): Promise<{ ok: boolean; message?: string }> {
  if (healActionId.startsWith('task:')) {
    const taskId = healActionId.slice('task:'.length);
    if (taskId.length === 0) {
      return Promise.reject(
        new ApiError(400, `heal id 缺少工单号（${healActionId}）。请打开该异常详情后重试。`),
      );
    }
    return requestJson<{ ok: boolean; message?: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}/heal`,
      { method: 'POST' },
    );
  }

  /*
   * `zone.<zoneId>.<action>`: the id is namespaced and the zone id itself contains
   * dots, so the action is read from the tail and the rest is the id.
   */
  if (healActionId.startsWith('zone.')) {
    const lastDot = healActionId.lastIndexOf('.');
    if (lastDot > 'zone.'.length) {
      const zoneId = healActionId.slice('zone.'.length, lastDot);
      const action = healActionId.slice(lastDot + 1);
      if (action === 'restart' || action === 'resume') {
        return requestJson<{ ok: boolean; message?: string }>(
          `/api/zones/${encodeURIComponent(zoneId)}/${action}`,
          { method: 'POST' },
        );
      }
    }
  }

  /*
   * A configuration or wish failure is not healable by restarting something: the
   * honest answer is a diagnostic that names the object (F24: unknown actions show a
   * diagnostic only).
   */
  if (healActionId.startsWith('config.') || healActionId === 'foundry.wish') {
    return Promise.reject(
      new ApiError(
        400,
        `该项不是可由系统自愈的对象（${healActionId}）：请打开对应的设置或造区面板处理。`,
      ),
    );
  }

  return Promise.reject(
    new ApiError(400, `无法识别的自愈标识（${healActionId}）：不派发任何工单。`),
  );
}
