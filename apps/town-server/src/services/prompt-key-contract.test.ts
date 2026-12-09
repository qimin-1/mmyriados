import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ROLE_PROMPT_PREFIX } from './task-executor-support.js';

/**
 * The web console and the server must agree on the prompt key.
 *
 * They disagreed once: the server read `role:MAYOR`, the console wrote
 * `role.mayor`. Nothing threw — the read fell back to the persona card and the
 * save landed on a key the backend never reads — so the prompt tab looked
 * functional while changing nothing. This pins the console source to the
 * server's spelling without importing across package boundaries (the server
 * tsconfig is rooted at its own `src`).
 *
 * Comments are stripped before scanning: the files *explain* the old dotted
 * mistake, and a naive scan would flag the explanation instead of the code.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const CONSOLE_KEY_MODULE = path.join(
  REPO_ROOT,
  'apps/town-web/src/inspector/role-prompt-key.ts',
);
const CONSOLE_MODAL = path.join(REPO_ROOT, 'apps/town-web/src/inspector/AgentChatModal.tsx');

/** Drops line and block comments so assertions see only executable text. */
function stripComments(source: string): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutBlocks
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

describe('prompt template key agreement', () => {
  it('the server prefix is the colon form', () => {
    expect(ROLE_PROMPT_PREFIX).toBe('role:');
  });

  it('the console key module builds the server spelling', async () => {
    const source = stripComments(await readFile(CONSOLE_KEY_MODULE, 'utf8'));
    expect(source).toContain('`role:${role}`');
    expect(source).not.toMatch(/role\.\$\{/);
    expect(source).not.toContain('toLowerCase');
  });

  it('the inspector never builds a dotted or lowercased key', async () => {
    const source = stripComments(await readFile(CONSOLE_MODAL, 'utf8'));
    expect(source).not.toMatch(/role\.\$\{/);
    // The read, the save and the reset paths must all go through the helper.
    const helperUses = source.match(/rolePromptKey\(/g) ?? [];
    expect(helperUses.length).toBeGreaterThanOrEqual(3);
  });
});