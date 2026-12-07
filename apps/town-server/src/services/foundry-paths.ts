/**
 * Path containment helpers for the foundry.
 *
 * A generated package contains paths the agent wrote, so every path that reaches
 * the filesystem is re-resolved and checked against its intended root. Refusing
 * an escaping path is the only safe answer: a package that points outside its own
 * directory is not something to publish.
 */
import path from 'node:path';

/** True when `candidate` resolves inside `root` (or is root itself). */
export function isInside(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(candidate);
  if (resolvedTarget === resolvedRoot) return true;
  return resolvedTarget.startsWith(resolvedRoot + path.sep);
}

/**
 * Joins `segment` onto `root` and refuses the result if it escapes.
 *
 * `segment` is a slug or a package-relative file name, so it must not contain a
 * separator that could climb out.
 */
export function safeJoin(root: string, segment: string): string | null {
  if (!segment || segment.includes('\x00')) return null;
  if (segment.includes('..')) return null;
  const candidate = path.join(root, segment);
  return isInside(candidate, root) ? candidate : null;
}

/** A zone slug is lower-case alnum with single hyphens, per the zone-id schema. */
export function isSafeSlug(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 36;
}
