/**
 * Slug rules for skill identifiers and discovery.
 *
 * Both helpers live here, on their own, so the transformations are explicit
 * statements rather than a chain of method calls, and so they can be asserted
 * directly in a test.
 */

/** Separator inserted where input had non-alphanumeric runs. */
const SEP = '-';

/** Longest skill id accepted. */
const MAX_ID = 64;

/**
 * Derives a stable kebab-case id from a title or file name.
 *
 * Lower-cased, non-alphanumeric runs collapsed to a single hyphen, hyphens
 * trimmed from both ends, then truncated.
 */
export function slugifySkillId(raw: string): string {
  const lowered = raw.toLowerCase();
  const collapsed = lowered.replace(/[^a-z0-9]+/g, SEP);
  const trimmed = collapsed.replace(/^-+/, '').replace(/-+$/, '');
  return trimmed.slice(0, MAX_ID);
}
