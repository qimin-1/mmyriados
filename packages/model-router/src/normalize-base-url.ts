/**
 * Base-URL normalisation for model endpoints.
 *
 * Owners paste whatever the provider's docs show, which is usually the full
 * endpoint (`https://api.example.com/v1/chat/completions`). Storing that verbatim
 * makes every derived URL wrong: the codec appends `/chat/completions` again and
 * the provider answers 404.
 *
 * The fix belongs at the boundary, so this is a pure function applied on write
 * (endpoint create/update) and again before every request, because a row written
 * by an older version may still carry a suffix.
 */

/** Endpoint suffixes that must never survive into the stored base URL. */
const STRIPPABLE_SUFFIXES: readonly RegExp[] = [
  /\/chat\/completions$/i,
  /\/embeddings$/i,
  /\/models$/i,
  /\/responses$/i,
  /\/completions$/i,
];

/**
 * Normalises a provider base URL.
 *
 * - trims whitespace and trailing slashes
 * - strips one known endpoint suffix (repeatedly, in case a row has two)
 * - preserves any path prefix and query-free form otherwise
 *
 * Examples:
 *   `https://api.example.com/v1/chat/completions` -> `https://api.example.com/v1`
 *   `https://api.openai.com/v1/`             -> `https://api.openai.com/v1`
 *   `https://x.cn/v1/embeddings/`            -> `https://x.cn/v1`
 */
export function normalizeEndpointBaseUrl(rawUrl: string): string {
  let url = rawUrl.trim();
  if (url.length === 0) return url;

  // Drop trailing slashes first: `/v1/chat/completions/` should still strip.
  url = url.replace(/\/+$/, '');

  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const pattern of STRIPPABLE_SUFFIXES) {
      if (pattern.test(url)) {
        url = url.replace(pattern, '');
        stripped = true;
        break;
      }
    }
  }

  // Removing a suffix can leave a trailing slash (`/v1//` -> `/v1/`).
  return url.replace(/\/+$/, '');
}
