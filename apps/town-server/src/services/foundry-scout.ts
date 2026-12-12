/**
 * Gap 12 — `FOUNDRY_WISH` never looked for prior art.
 *
 * Only `FOUNDRY_IMPORT_REPO` touched an upstream repository, and only because the owner
 * named one. A wish like "read my bank statements" was authored from scratch even when
 * three maintained implementations existed, so every build rebuilt what was already there.
 *
 * This is the scout: a read-only, short-timeout GitHub search that ranks the top three
 * candidates, checks their licences, and hands the orchestrator a decision it can act on —
 * import and wrap, or build from scratch.
 *
 * Three rules it obeys, each for a measured reason:
 *
 *   * read-only and time-boxed. The foundry round already has a deadline, and a search
 *     that hangs must not consume it.
 *   * a licence is checked, not assumed. Copyleft code pulled into a zone is a licensing
 *     problem for the operator, not a technical one.
 *   * it never decides on its own. It returns candidates plus a recommendation; the
 *     orchestrator and, above all, the round's own authoring step decide.
 */

export interface ScoutCandidate {
  readonly fullName: string;
  readonly htmlUrl: string;
  readonly description: string;
  readonly stars: number;
  readonly license: string | null;
  /** `permissive` may be wrapped directly; `copyleft` needs owner approval. */
  readonly licenseClass: 'permissive' | 'copyleft' | 'unknown';
  /** 0–1: how well this repository matches the wish text. */
  readonly fit: number;
  readonly updatedAt: string | null;
}

export interface ScoutResult {
  readonly ok: boolean;
  readonly candidates: readonly ScoutCandidate[];
  /** The orchestrator's input: what to do with the top candidate. */
  readonly recommendation: 'import' | 'self-build' | 'needs-owner-approval';
  readonly reason: string;
}

/** Licences whose terms allow wrapping without asking. */
const PERMISSIVE = /\b(mit|apache[- ]?2|bsd[- ]?[23]|isc|unlicense|0bsd)\b/i;
/** Licences that would oblige the operator to publish their own code. */
const COPYLEFT = /\b(gpl|agpl|lgpl|mpl|epl|eupl)\b/i;

/** Time budget for the whole scout; the round's own deadline is longer. */
const SCOUT_TIMEOUT_MS = 6_000;
/** Top-K the spec names. */
const TOP_K = 3;

/**
 * Searches GitHub for prior art for `wishText`.
 *
 * Returns `ok: false` with a reason rather than throwing: a wish that cannot be scouted is
 * still a wish the foundry can build, and the caller only needs to know it has no
 * candidates.
 */
export async function scoutForWish(input: {
  readonly wishText: string;
  /** Injectable for a test; defaults to `fetch`. */
  readonly fetchImpl?: typeof fetch;
  /** A token lifts the anonymous rate limit; never logged. */
  readonly token?: string;
  readonly signal?: AbortSignal;
}): Promise<ScoutResult> {
  const query = buildQuery(input.wishText);
  if (query.length === 0) {
    return { ok: false, candidates: [], recommendation: 'self-build', reason: 'empty wish text' };
  }

  const doFetch = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SCOUT_TIMEOUT_MS);
  // An outside abort (the round gave up) also stops the search.
  input.signal?.addEventListener('abort', () => controller.abort(), { once: true });

  try {
    const url =
      'https://api.github.com/search/repositories?q=' +
      encodeURIComponent(query) +
      '&sort=stars&order=desc&per_page=' +
      String(TOP_K * 2);
    const response = await doFetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        ok: false,
        candidates: [],
        recommendation: 'self-build',
        reason: `github search answered ${String(response.status)}`,
      };
    }

    const body = (await response.json()) as { items?: unknown };
    const items = Array.isArray(body.items) ? body.items : [];
    const candidates: ScoutCandidate[] = [];
    for (const raw of items) {
      const item = raw as Record<string, unknown>;
      const fullName = String(item['full_name'] ?? '');
      if (fullName.length === 0) continue;
      // A fork's stars measure the original, not this copy.
      if (item['fork'] === true) continue;
      const licenseObj = item['license'] as Record<string, unknown> | null | undefined;
      const license = licenseObj ? String(licenseObj['spdx_id'] ?? licenseObj['name'] ?? '') : null;
      candidates.push({
        fullName,
        htmlUrl: String(item['html_url'] ?? ''),
        description: String(item['description'] ?? '').slice(0, 200),
        stars: Number(item['stargazers_count'] ?? 0),
        license: license && license.length > 0 ? license : null,
        licenseClass: classifyLicense(license),
        fit: fitScore(input.wishText, item),
        updatedAt: item['pushed_at'] ? String(item['pushed_at']) : null,
      });
      if (candidates.length >= TOP_K) break;
    }

    if (candidates.length === 0) {
      return {
        ok: true,
        candidates: [],
        recommendation: 'self-build',
        reason: 'no matching repository; build from scratch',
      };
    }

    /*
     * The best USABLE match, not whichever came first.
     *
     * The first version looked only at `candidates[0]` and returned
     * `needs-owner-approval` when it was GPL or unlicensed — which aborted the entire wish
     * before authoring began. A wish has not chosen a repository; a wish has said what it
     * wants. So the scan continues down the three, and if none of them can be wrapped the
     * answer is to write it, never to fail.
     */
    const usable = candidates.find(
      (candidate) => candidate.fit >= 0.2 && candidate.licenseClass === 'permissive',
    );
    if (usable) {
      return {
        ok: true,
        candidates,
        recommendation: 'import',
        reason: `top usable match ${usable.fullName} (${usable.license ?? 'permissive'}, ${String(usable.stars)} stars, fit ${usable.fit.toFixed(2)})`,
      };
    }

    const best = candidates[0]!;
    if (best.fit < 0.2) {
      return {
        ok: true,
        candidates,
        recommendation: 'self-build',
        reason: `top match ${best.fullName} is a weak fit (${best.fit.toFixed(2)}); build from scratch`,
      };
    }
    /*
     * Matching repositories exist but none is permissive. The wish is still buildable: the
     * requirement was a capability, not this code. Say which candidates were excluded so the
     * console shows why the foundry is writing rather than wrapping.
     */
    const excluded = candidates
      .filter((candidate) => candidate.licenseClass !== 'permissive')
      .map((candidate) => `${candidate.fullName} (${candidate.license ?? 'no licence'})`)
      .join(', ');
    return {
      ok: true,
      candidates,
      recommendation: 'self-build',
      reason: `no permissively licensed match; excluded ${excluded}; implementing from scratch`,
    };
  } catch (err) {
    return {
      ok: false,
      candidates: [],
      recommendation: 'self-build',
      reason:
        err instanceof Error && err.name === 'AbortError'
          ? 'github search timed out'
          : `github search failed: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The search query, from free wish text.
 *
 * GitHub's search is keyword-based and a whole sentence ranks badly, so stop-word-ish
 * tokens are dropped and the five longest remaining words are used. Chinese words survive
 * this because they are not split: the query is sent as-is and GitHub matches the text of
 * a repository description, which is what a Chinese wish can match against.
 */
function buildQuery(wishText: string): string {
  const cleaned = wishText
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2)
    .filter((token) => !STOP_WORDS.has(token.toLowerCase()));
  return cleaned.slice(0, 5).join(' ');
}

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'want',
  'need',
  'make',
  'please',
  'can',
  'you',
  'a',
  'an',
  'to',
  'of',
  'in',
  'on',
  'my',
]);

/** Classifies a licence identifier. */
export function classifyLicense(spdxOrName: string | null): ScoutCandidate['licenseClass'] {
  if (!spdxOrName) return 'unknown';
  const value = spdxOrName.trim();
  if (value.length === 0 || /noassertion|none/i.test(value)) return 'unknown';
  // Copyleft is checked first: "LGPL" also matches the permissive-looking `gpl` fragment.
  if (COPYLEFT.test(value)) return 'copyleft';
  if (PERMISSIVE.test(value)) return 'permissive';
  return 'unknown';
}

/**
 * A crude relevance score, 0–1.
 *
 * Deliberately simple: the foundry's own authoring step is the real judge, and a
 * sophisticated scorer here would only make the evidence harder to explain. Stars and
 * recency contribute a little, because an abandoned repository is a poor thing to wrap.
 */
function fitScore(wishText: string, item: Record<string, unknown>): number {
  const haystack = (
    String(item['name'] ?? '') +
    ' ' +
    String(item['description'] ?? '') +
    ' ' +
    (Array.isArray(item['topics']) ? (item['topics'] as unknown[]).join(' ') : '')
  ).toLowerCase();
  const tokens = wishText
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2);
  if (tokens.length === 0 || haystack.length === 0) return 0;

  const matched = tokens.filter((token) => haystack.includes(token)).length;
  const textFit = matched / tokens.length;

  const stars = Number(item['stargazers_count'] ?? 0);
  const starBonus = Math.min(0.2, Math.log10(stars + 1) / 20);

  const pushed = item['pushed_at'] ? Date.parse(String(item['pushed_at'])) : Number.NaN;
  const ageDays = Number.isFinite(pushed) ? (Date.now() - pushed) / 86_400_000 : 3_650;
  const recencyBonus = ageDays < 365 ? 0.1 : ageDays < 1_095 ? 0.05 : 0;

  return Math.min(1, Number((textFit * 0.8 + starBonus + recencyBonus).toFixed(3)));
}
