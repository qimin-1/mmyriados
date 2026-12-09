/**
 * The shared fetch wrapper and its error type.
 *
 * Split out of `client.ts` so other API modules (prompts, and anything added
 * later) can use the same error shape without importing the whole town client —
 * and so `client.ts` stays under the 800-line rail.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly healActionId?: string;
  /**
   * Seconds the caller must wait, taken from the `Retry-After` header.
   *
   * Both rate-limiting layers send it (nginx's 429 and the application's), and
   * without it the login screen can only say "too many attempts" with no
   * indication of when trying again will work.
   */
  readonly retryAfterSec?: number;

  constructor(status: number, message: string, healActionId?: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.healActionId = healActionId;
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * `fetch` with cookies, JSON handling and a typed error.
 *
 * A non-2xx response becomes an `ApiError` carrying the server's own message,
 * the optional heal action id, and the retry delay, so callers never have to
 * parse an error body themselves.
 */
export async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });

  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { message: text };
    }
  }

  if (!response.ok) {
    const msg =
      (typeof parsed.message === 'string' && parsed.message) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      `请求失败 (${response.status})`;
    const healId = typeof parsed.healActionId === 'string' ? parsed.healActionId : undefined;
    // `Retry-After` is either delta-seconds or an HTTP date; only the numeric
    // form is produced by either limiter here, and anything else is ignored
    // rather than guessed at.
    const retryHeader = response.headers.get('retry-after');
    const retrySeconds = retryHeader === null ? undefined : Number(retryHeader);
    const retryAfterSec =
      retrySeconds !== undefined && Number.isFinite(retrySeconds) && retrySeconds > 0
        ? Math.ceil(retrySeconds)
        : undefined;
    throw new ApiError(response.status, msg, healId, retryAfterSec);
  }

  return parsed as unknown as T;
}