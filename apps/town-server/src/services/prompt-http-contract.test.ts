import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Prompt-template HTTP shapes on the server side.
 *
 * The old console once read `res.active_prompt_text` while the server answers
 * `{ prompt: { active_prompt_text } }`, turning a save into a blank textarea.
 * That console was removed on 2026-12-15; the envelope is still the server
 * contract the V7.2 console consumes, so the server assertions stay.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const SERVER_ROUTES = path.join(REPO_ROOT, 'apps/town-server/src/routes/agents-chat.routes.ts');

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
});
