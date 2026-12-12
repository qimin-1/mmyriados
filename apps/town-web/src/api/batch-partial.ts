/**
 * A non-2xx batch answer that still carries per-item results.
 *
 * `POST /api/models/batch` answers 409 when nothing was created, but the body still holds
 * `results` — which models already existed and why each failed. `requestJson` throws on any
 * non-2xx, so the dialog could only ever say "批量导入失败". The thrown error now carries the
 * parsed body, and this turns it back into the value the caller was written to handle.
 *
 * Lives outside `client.ts` because that file sits at the 800-line rail.
 */
export interface BatchModelResult {
  readonly results: Array<{ modelName: string; modelId: string; ok: boolean; error?: string }>;
  readonly created?: number;
  readonly failed?: number;
}

export function reusePartialBatch(err: unknown): BatchModelResult {
  const body = (err as { body?: Record<string, unknown> }).body;
  if (body && Array.isArray(body['results'])) {
    return body as unknown as BatchModelResult;
  }
  throw err;
}
