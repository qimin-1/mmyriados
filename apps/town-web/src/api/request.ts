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
  /**
   * The parsed response body, when there was one.
   *
   * A route that reports a *partial* success with a non-2xx code (the model batch import
   * answers 409 when nothing was created, but still carries the per-model `results`) was
   * unreachable: the caller only ever saw a thrown error, so the dialog said "批量导入失败"
   * instead of which models existed.
   */
  readonly body?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    healActionId?: string,
    retryAfterSec?: number,
    body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.healActionId = healActionId;
    this.retryAfterSec = retryAfterSec;
    this.body = body;
  }
}

/**
 * `fetch` with cookies, JSON handling and a typed error.
 *
 * A non-2xx response becomes an `ApiError` carrying the server's own message,
 * the optional heal action id, and the retry delay, so callers never have to
 * parse an error body themselves.
 */
/**
 * Called on every 401 so the app can return to the login screen.
 *
 * Measured: a revoked session left the console fully rendered with every panel
 * showing its own error toast, and nothing ever sent the user back to the login
 * form. `townStore` installs this hook once at startup; request.ts does not
 * import the store, which would be circular.
 */
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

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
    if (response.status === 401) onUnauthorized?.();
    throw new ApiError(response.status, msg, healId, retryAfterSec, parsed);
  }

  return parsed as unknown as T;
}