/**
 * File-name rules for the skill inbox.
 *
 * One regular expression, kept in its own module so the rule has a single home
 * and can be asserted directly. It excludes path separators and dot-dot by
 * construction rather than rejecting them afterwards.
 */

/** A plain markdown file name: letters, digits, dot, underscore, hyphen. */
export const MARKDOWN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/** Longest inbox file name accepted, to bound log lines and ids. */
export const MAX_INBOX_NAME = 128;
