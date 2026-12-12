/**
 * Gap 12 — the foundry never looked for prior art, and wrote its tool map in the wrong place.
 *
 * Three defects, each measured:
 *
 *   * `FOUNDRY_WISH` went from the wish text straight to the authoring prompt. A wish with
 *     three maintained implementations was built from a blank page every time, and a
 *     copyleft match would have been wrapped without the owner being asked.
 *   * `tools.map.json` was written at the zone root, not the spec's `adapters/`.
 *   * `publishZone` broadcast the coordinates that lost the grid race, not the ones that
 *     landed.
 */
import { describe, expect, it, vi } from 'vitest';

import { classifyLicense, scoutForWish } from './foundry-scout.js';

/** A `fetch` that returns one canned GitHub search page. */
function fakeFetch(items: unknown[], status = 200) {
  const calls: string[] = [];
  const impl = vi.fn(async (url: string) => {
    calls.push(url);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ items }),
    };
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const REPO = {
  full_name: 'someone/bank-reader',
  html_url: 'https://github.com/someone/bank-reader',
  description: 'Parse bank statements into CSV',
  stargazers_count: 1200,
  license: { spdx_id: 'MIT', name: 'MIT License' },
  pushed_at: new Date().toISOString(),
  fork: false,
  topics: ['bank', 'statement', 'csv'],
};

describe('the licence classifier', () => {
  it('allows permissive licences', () => {
    for (const licence of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'Unlicense']) {
      expect(classifyLicense(licence), licence).toBe('permissive');
    }
  });

  it('flags copyleft, which obliges the operator to publish', () => {
    for (const licence of ['GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'MPL-2.0']) {
      expect(classifyLicense(licence), licence).toBe('copyleft');
    }
  });

  it('treats a missing or NOASSERTION licence as unknown rather than permissive', () => {
    for (const licence of [null, '', 'NOASSERTION', 'None']) {
      expect(classifyLicense(licence), String(licence)).toBe('unknown');
    }
  });
});

describe('scouting a wish', () => {
  it('returns the top three and recommends importing a permissive match', async () => {
    const { impl } = fakeFetch([
      REPO,
      { ...REPO, full_name: 'b/two' },
      { ...REPO, full_name: 'c/three' },
      { ...REPO, full_name: 'd/four' },
    ]);

    const result = await scoutForWish({ wishText: 'parse bank statements csv', fetchImpl: impl });

    expect(result.ok).toBe(true);
    expect(result.candidates).toHaveLength(3);
    expect(result.recommendation).toBe('import');
    expect(result.candidates[0]!.fullName).toBe('someone/bank-reader');
  });

  it('falls back to self-build when the only match is copyleft', async () => {
    // A wish has not chosen a repository, so an unusable top match must not abort the build:
    // the foundry implements the capability instead, and says which candidate it excluded.
    const { impl } = fakeFetch([
      { ...REPO, license: { spdx_id: 'AGPL-3.0', name: 'AGPL' } },
    ]);

    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });

    expect(result.recommendation).toBe('self-build');
    expect(result.reason).toContain('AGPL');
  });

  it('falls back to self-build when no candidate declares a licence', async () => {
    const { impl } = fakeFetch([{ ...REPO, license: null }]);
    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });
    expect(result.recommendation).toBe('self-build');
    expect(result.reason).toContain('no licence');
  });

  it('skips forks, whose stars measure the original', async () => {
    const { impl } = fakeFetch([{ ...REPO, fork: true }, { ...REPO, full_name: 'real/one' }]);
    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });
    expect(result.candidates.map((c) => c.fullName)).toEqual(['real/one']);
  });

  it('recommends self-build for a weak match', async () => {
    // Nothing in the wish appears in the name, description or topics.
    const { impl } = fakeFetch([
      {
        full_name: 'someone/game-engine',
        html_url: 'https://github.com/someone/game-engine',
        description: 'a 3d renderer',
        stargazers_count: 10,
        license: { spdx_id: 'MIT' },
        pushed_at: '2024-01-01T00:00:00Z',
        fork: false,
        name: 'game-engine',
        topics: ['rendering'],
      },
    ]);
    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });
    expect(result.recommendation).toBe('self-build');
  });

  it('recommends self-build when nothing matched at all', async () => {
    const { impl } = fakeFetch([]);
    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });
    expect(result.ok).toBe(true);
    expect(result.candidates).toEqual([]);
    expect(result.recommendation).toBe('self-build');
  });

  it('does not throw when GitHub answers an error', async () => {
    const { impl } = fakeFetch([], 403);
    const result = await scoutForWish({ wishText: 'parse bank statements', fetchImpl: impl });
    expect(result.ok).toBe(false);
    expect(result.recommendation).toBe('self-build');
    expect(result.reason).toContain('403');
  });

  it('does not throw when the search times out', async () => {
    const impl = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    const result = await scoutForWish({
      wishText: 'parse bank statements',
      fetchImpl: impl as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('timed out');
  });

  it('builds a query from the wish text and drops stop words', async () => {
    const { impl, calls } = fakeFetch([REPO]);
    await scoutForWish({
      wishText: 'I want to parse the bank statements for my account',
      fetchImpl: impl,
    });
    const q = decodeURIComponent(calls[0]!.split('q=')[1]!.split('&')[0]!);
    expect(q).not.toContain('the');
    expect(q).toContain('parse');
    // Five tokens at most: a whole sentence ranks badly on GitHub search.
    expect(q.split(' ').length).toBeLessThanOrEqual(5);
  });

  it('sends no Authorization header when no token is configured', async () => {
    // A token is optional; leaking an empty `Bearer ` is not.
    const captured: Array<Record<string, string>> = [];
    const impl = vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      captured.push(init.headers);
      return { ok: true, status: 200, json: async () => ({ items: [REPO] }) };
    });
    await scoutForWish({
      wishText: 'parse statements',
      fetchImpl: impl as unknown as typeof fetch,
    });
    expect('Authorization' in captured[0]!).toBe(false);
  });
});
