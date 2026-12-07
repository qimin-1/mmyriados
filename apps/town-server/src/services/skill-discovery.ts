/**
 * Discovers skill candidates for the 12-hour hunt.
 *
 * The scheduler was given `async () => []`, so the hunt reported success while
 * discovering nothing — a no-op dressed as a feature. Real sources:
 *
 *   1. the local inbox directory `data/skills-arsenal/inbox/*.md`
 *   2. remote feed URLs supplied by configuration
 *
 * Parsing lives in `skill-candidate-parse.ts`; this file only reads sources and
 * merges the results.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  candidateFromMarkdown,
  candidatesFromFeedBody,
  type SkillCandidate,
} from './skill-candidate-parse.js';
import { MARKDOWN_NAME_PATTERN, MAX_INBOX_NAME } from './skill-inbox-rules.js';
import { slugifySkillId } from './skill-slug.js';

export type { SkillCandidate } from './skill-candidate-parse.js';

/** Reads one feed body. Returns null on any failure. */
export type FeedReader = (url: string, timeoutMs: number) => Promise<string | null>;

export interface DiscoverOptions {
  readonly inboxDir: string;
  readonly feedUrls: readonly string[];
  /** Reads a feed body; injected so tests need no network. */
  readonly readFeed: FeedReader;
  readonly timeoutMs?: number;
  readonly onWarning?: (detail: string) => void;
}

/**
 * Scans the local inbox for markdown files.
 *
 * A missing directory returns [] rather than throwing: on a fresh host the inbox
 * does not exist yet, and that is not a failure.
 */
export async function discoverFromInbox(inboxDir: string): Promise<SkillCandidate[]> {
  const root = path.resolve(inboxDir);

  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return [];
  }

  const candidates: SkillCandidate[] = [];
  for (const entry of entries) {
    if (entry.length > MAX_INBOX_NAME) continue;
    if (!MARKDOWN_NAME_PATTERN.test(entry)) continue;
    if (entry.includes('..')) continue;

    const file = path.resolve(root, entry);
    // The resolved path must still sit inside the inbox.
    if (!file.startsWith(root + path.sep)) continue;

    try {
      const markdown = await fs.readFile(file, 'utf8');
      const stem = entry.slice(0, entry.length - 3);
      const skillId = slugifySkillId(stem);
      if (!skillId) continue;
      candidates.push(candidateFromMarkdown(markdown, { skillId }));
    } catch {
      // Unreadable file: skip it rather than aborting the whole hunt.
      continue;
    }
  }
  return candidates;
}

/**
 * Discovers candidates from every configured source.
 *
 * Duplicates collapse by `skillId`, first source wins, so an inbox copy of a skill
 * is not indexed twice in one hunt.
 */
export async function discoverSkillCandidates(
  options: DiscoverOptions,
): Promise<SkillCandidate[]> {
  const fromInbox = await discoverFromInbox(options.inboxDir);
  const timeoutMs = options.timeoutMs ?? 15_000;

  const fromFeeds: SkillCandidate[] = [];
  for (const feedUrl of options.feedUrls) {
    const body = await options.readFeed(feedUrl, timeoutMs);
    if (body === null) {
      options.onWarning?.('feed ' + feedUrl + ' could not be read');
      continue;
    }
    fromFeeds.push(...candidatesFromFeedBody(body, feedUrl));
  }

  const byId = new Map<string, SkillCandidate>();
  for (const candidate of [...fromInbox, ...fromFeeds]) {
    if (!byId.has(candidate.skillId)) byId.set(candidate.skillId, candidate);
  }
  return [...byId.values()];
}
