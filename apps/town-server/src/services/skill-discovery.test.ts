/**
 * Tests for the skill hunt's discovery path.
 *
 * The hunt used to be handed `async () => []`, so "success" meant "found
 * nothing". These tests pin the three things that make discovery real:
 * the inbox is scanned, feeds are parsed, and a hostile feed URL never leaves
 * the process.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  checkFeedUrl,
  createFeedReader,
  isBlockedAddress,
  resolvePublicAddress,
} from './skill-feed-reader.js';
import { candidatesFromFeedBody, candidatesFromJsonArray } from './skill-candidate-parse.js';
import { discoverFromInbox, discoverSkillCandidates } from './skill-discovery.js';
import { slugifySkillId } from './skill-slug.js';

let inboxDir: string;

beforeEach(async () => {
  inboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-inbox-'));
});

afterEach(async () => {
  await fs.rm(inboxDir, { recursive: true, force: true });
});

describe('slugifySkillId', () => {
  it('lower-cases and collapses separators', () => {
    expect(slugifySkillId('Invoice OCR  Helper')).toBe('invoice-ocr-helper');
  });

  it('trims leading and trailing separators', () => {
    expect(slugifySkillId('__pdf__split__.MD')).toBe('pdf-split-md');
  });

  it('truncates long ids', () => {
    expect(slugifySkillId('a'.repeat(200)).length).toBe(64);
  });

  it('returns an empty string when nothing survives', () => {
    expect(slugifySkillId('///')).toBe('');
  });
});

describe('discoverFromInbox', () => {
  it('reads markdown files from the inbox', async () => {
    await fs.writeFile(
      path.join(inboxDir, 'invoice-ocr.md'),
      '# 发票识别\n\n从截图里读出金额与税额。\n',
      'utf8',
    );

    const candidates = await discoverFromInbox(inboxDir);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.skillId).toBe('invoice-ocr');
    expect(candidates[0]!.displayName).toBe('发票识别');
    expect(candidates[0]!.briefTriggerDesc).toBe('从截图里读出金额与税额。');
  });

  it('ignores non-markdown files', async () => {
    await fs.writeFile(path.join(inboxDir, 'notes.txt'), '# nope', 'utf8');
    await fs.writeFile(path.join(inboxDir, 'real.md'), '# real', 'utf8');
    const candidates = await discoverFromInbox(inboxDir);
    expect(candidates.map((candidate) => candidate.skillId)).toEqual(['real']);
  });

  it('ignores names that are not plain markdown', async () => {
    await fs.writeFile(path.join(inboxDir, '.hidden.md'), '# hidden', 'utf8');
    const candidates = await discoverFromInbox(inboxDir);
    expect(candidates).toHaveLength(0);
  });

  it('returns [] for a missing inbox rather than throwing', async () => {
    const candidates = await discoverFromInbox(path.join(inboxDir, 'does-not-exist'));
    expect(candidates).toEqual([]);
  });
});

describe('candidatesFromFeedBody', () => {
  it('parses a single markdown document', () => {
    const candidates = candidatesFromFeedBody('# 报表核对\n\n对齐两张表。\n', 'https://example.com/skills/report-check.md');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.skillId).toBe('report-check-md');
    expect(candidates[0]!.sourceRepoUrl).toBe('https://example.com/skills/report-check.md');
  });

  it('parses a JSON array feed', () => {
    const body = JSON.stringify([
      { skillId: 'zip-unpack', displayName: '解压', markdown: '# 解压\n\n解压 zip。' },
      { name: 'csv-join', body: '# 合并\n\n合并 csv。' },
      { nonsense: true },
    ]);
    const candidates = candidatesFromJsonArray(body, 'https://example.com/feed.json');
    expect(candidates.map((candidate) => candidate.skillId)).toEqual(['zip-unpack', 'csv-join']);
  });

  it('returns [] for malformed JSON', () => {
    expect(candidatesFromJsonArray('{not json', 'https://example.com/f.json')).toEqual([]);
  });
});

describe('discoverSkillCandidates', () => {
  it('merges inbox and feeds, first source wins', async () => {
    await fs.writeFile(path.join(inboxDir, 'shared.md'), '# 本地版本\n\n本地。', 'utf8');

    const candidates = await discoverSkillCandidates({
      inboxDir,
      feedUrls: ['https://example.com/a.md', 'https://example.com/b.md'],
      readFeed: async (url) => {
        if (url.endsWith('/b.md')) return '# 远端 B\n\n远端。';
        return '# 远端 A\n\n同名但不应覆盖本地。';
      },
    });

    const byId = new Map(candidates.map((candidate) => [candidate.skillId, candidate]));
    expect(byId.get('shared')!.displayName).toBe('本地版本');
    expect(byId.get('b-md')!.displayName).toBe('远端 B');
  });

  it('skips a feed that cannot be read and keeps going', async () => {
    const warnings: string[] = [];
    const candidates = await discoverSkillCandidates({
      inboxDir,
      feedUrls: ['https://example.com/dead.md', 'https://example.com/live.md'],
      readFeed: async (url) => (url.endsWith('/live.md') ? '# 活着\n\nok' : null),
      onWarning: (detail) => warnings.push(detail),
    });

    expect(candidates.map((candidate) => candidate.skillId)).toEqual(['live-md']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('dead.md');
  });
});

describe('feed URL guard', () => {
  it('accepts a plain public https URL', () => {
    expect(checkFeedUrl('https://example.com/skills.md').ok).toBe(true);
  });

  it('rejects non-http schemes', () => {
    expect(checkFeedUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkFeedUrl('ftp://example.com/x').ok).toBe(false);
  });

  it('rejects credentials embedded in the URL', () => {
    expect(checkFeedUrl('https://user:pass@example.com/x').ok).toBe(false);
  });

  it('rejects loopback and private literals', () => {
    expect(checkFeedUrl('http://127.0.0.1:18700/api/health').ok).toBe(false);
    expect(checkFeedUrl('http://localhost/x').ok).toBe(false);
    // 192.0.2.0/24 is the TEST-NET-1 documentation range: routing must treat it
    // as private, and naming a documentation address keeps this fixture free of
    // any real host.
    expect(checkFeedUrl('http://192.0.2.10/x').ok).toBe(false);
    expect(checkFeedUrl('http://[::1]/x').ok).toBe(false);
  });

  it('classifies address ranges', () => {
    expect(isBlockedAddress('10.1.2.3')).toBe(true);
    expect(isBlockedAddress('172.16.0.1')).toBe(true);
    expect(isBlockedAddress('172.32.0.1')).toBe(false);
    expect(isBlockedAddress('169.254.1.1')).toBe(true);
    expect(isBlockedAddress('100.64.1.1')).toBe(true);
    expect(isBlockedAddress('8.8.8.8')).toBe(false);
    expect(isBlockedAddress('fd00::1')).toBe(true);
    expect(isBlockedAddress('2001:4860:4860::8888')).toBe(false);
  });

  it('refuses to resolve a private name', async () => {
    await expect(resolvePublicAddress('10.0.0.1')).rejects.toThrow(/blocked address/);
  });

  it('the reader rejects a blocked URL without any network call', async () => {
    let called = false;
    const reader = createFeedReader({
      timeoutMs: 100,
      onWarning: (detail) => {
        called = detail.includes('rejected');
      },
    });
    // If the guard failed, this would attempt a real request to the local server.
    const body = await reader('http://127.0.0.1:18700/api/health', 100);
    expect(body).toBeNull();
    expect(called).toBe(true);
  });
});
