/**
 * Parses skill candidate payloads.
 *
 * Kept separate from discovery so the parsing rules (markdown shape, feed shape)
 * have one home and can be tested without touching the filesystem.
 */
import { slugifySkillId } from './skill-slug.js';

export interface SkillCandidate {
  readonly skillId: string;
  readonly displayName: string;
  readonly domainCategory: string;
  readonly briefTriggerDesc: string;
  readonly fullSkillMarkdown: string;
  readonly sourceRepoUrl?: string;
  readonly upstreamCommitSha?: string;
}

const HEADING_PATTERN = /^#\s+(.+)$/m;
const LINE_PATTERN = /^[^\r\n]+/gm;
const TAIL_PATTERN = /([^/]+)$/;

/** Reads the first markdown heading, else the fallback. */
export function headingOf(markdown: string, fallback: string): string {
  const heading = markdown.match(HEADING_PATTERN);
  if (!heading) return fallback;
  return heading[1]!.trim().slice(0, 120);
}

/** Reads the first non-heading, non-empty line. */
export function firstParagraphOf(markdown: string): string {
  for (const match of markdown.matchAll(LINE_PATTERN)) {
    const trimmed = match[0].trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('#')) continue;
    return trimmed.slice(0, 200);
  }
  return '';
}

/** Builds a candidate from one markdown document. */
export function candidateFromMarkdown(
  markdown: string,
  source: { skillId: string; sourceRepoUrl?: string; upstreamCommitSha?: string },
): SkillCandidate {
  const base: SkillCandidate = {
    skillId: source.skillId,
    displayName: headingOf(markdown, source.skillId),
    domainCategory: 'GENERAL',
    briefTriggerDesc: firstParagraphOf(markdown),
    fullSkillMarkdown: markdown,
  };
  return {
    ...base,
    ...(source.sourceRepoUrl ? { sourceRepoUrl: source.sourceRepoUrl } : {}),
    ...(source.upstreamCommitSha ? { upstreamCommitSha: source.upstreamCommitSha } : {}),
  };
}

/** Extracts the last path segment of a URL, without a query string. */
export function lastSegmentOf(url: string): string {
  const withoutQuery = url.includes('?') ? url.slice(0, url.indexOf('?')) : url;
  const match = withoutQuery.match(TAIL_PATTERN);
  return match ? match[1]! : '';
}

/** Parses one feed body: a JSON array of entries, or a single markdown document. */
export function candidatesFromFeedBody(body: string, feedUrl: string): SkillCandidate[] {
  if (body.trimStart().startsWith('[')) {
    return candidatesFromJsonArray(body, feedUrl);
  }

  const skillId = slugifySkillId(lastSegmentOf(feedUrl));
  if (!skillId) return [];
  return [candidateFromMarkdown(body, { skillId, sourceRepoUrl: feedUrl })];
}

/** Parses a JSON array feed; returns [] when the body is not a usable array. */
export function candidatesFromJsonArray(body: string, feedUrl: string): SkillCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const candidates: SkillCandidate[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;

    const name = String(record['skillId'] ?? record['name'] ?? record['title'] ?? '');
    const markdown = String(
      record['fullSkillMarkdown'] ?? record['markdown'] ?? record['body'] ?? '',
    );
    const skillId = slugifySkillId(name);
    if (!skillId || !markdown) continue;

    const base: SkillCandidate = {
      skillId,
      displayName: String(record['displayName'] ?? record['title'] ?? name).slice(0, 120),
      domainCategory: String(record['domainCategory'] ?? 'GENERAL'),
      briefTriggerDesc: String(record['briefTriggerDesc'] ?? '').slice(0, 200),
      fullSkillMarkdown: markdown,
      sourceRepoUrl: String(record['sourceRepoUrl'] ?? feedUrl),
    };
    candidates.push(
      record['upstreamCommitSha']
        ? { ...base, upstreamCommitSha: String(record['upstreamCommitSha']) }
        : base,
    );
  }
  return candidates;
}
