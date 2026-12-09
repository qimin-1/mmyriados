import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Prompt-template HTTP shapes must match between server and console.
 *
 * Two mismatches shipped here and neither threw a 4xx:
 *   * the console built `role.mayor`, the server stores `role:MAYOR`;
 *   * the console read `res.active_prompt_text`, the server answers
 *     `{ prompt: { active_prompt_text } }`.
 * Both produced a silent empty textarea, so a save would have written blank
 * text over a working template. These assertions read the two source files and
 * pin the shapes together without importing across package boundaries.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const SERVER_ROUTES = path.join(REPO_ROOT, 'apps/town-server/src/routes/agents-chat.routes.ts');
/** The prompt calls live in their own module so `client.ts` stays under 800 lines. */
const CONSOLE_PROMPT_API = path.join(REPO_ROOT, 'apps/town-web/src/api/prompt-api.ts');
const CONSOLE_MODAL = path.join(REPO_ROOT, 'apps/town-web/src/inspector/AgentChatModal.tsx');

/** Drops comments so the prose that explains the old bug is not scanned. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

describe('prompt template HTTP contract', () => {
  it('the server wraps GET and PUT results in `prompt`', async () => {
    const source = stripComments(await readFile(SERVER_ROUTES, 'utf8'));
    const getHandler = source.slice(source.indexOf("app.get('/api/prompts/:key'"));
    expect(getHandler.slice(0, 600)).toContain('return { prompt: res.rows[0] }');

    const putAt = source.indexOf("app.put('/api/prompts/:key'");
    expect(putAt).toBeGreaterThan(-1);
    expect(source.slice(putAt, putAt + 1200)).toContain('return { prompt: res.rows[0] }');
  });

  it('the console client declares the same envelope', async () => {
    const source = stripComments(await readFile(CONSOLE_PROMPT_API, 'utf8'));
    // GET and PUT both declare `{ prompt: ... }`.
    expect(source).toContain('requestJson<{ prompt: PromptRow }>');
    expect(source).toContain('requestJson<{ prompt:');
    expect(source).not.toMatch(/requestJson<\{ template_key: string;/);
  });

  it('the inspector reads the row from inside the envelope', async () => {
    const source = stripComments(await readFile(CONSOLE_MODAL, 'utf8'));
    expect(source).toContain('res.prompt.active_prompt_text');
    expect(source).not.toContain('res.active_prompt_text');
  });
});