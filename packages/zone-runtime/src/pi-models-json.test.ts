/**
 * Patch 5 acceptance: the generated `models.json` shape.
 *
 * pi validates `providers["town-proxy"].models` against `--model` at startup and
 * falls back to a built-in catalogue when an entry carries only an `id` — a
 * catalogue that does not know the town's model ids. These assertions pin the
 * fields the addendum requires, so a "simplification" of the document fails here
 * instead of as an unknown-model error in a foundry round.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPiModelsJson, PROXY_TOKEN_ENV } from './pi-driver.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-models-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('patch 5 — models.json structure', () => {
  it('writes the provider under the id pi is told to use', () => {
    const doc = buildPiModelsJson('http://127.0.0.1:18701/internal/llm-proxy/v1', 'town-workhorse');
    expect(Object.keys(doc.providers)).toEqual(['town-proxy']);
    expect(doc.providers['town-proxy'].api).toBe('openai-completions');
    expect(doc.providers['town-proxy'].baseUrl).toBe(
      'http://127.0.0.1:18701/internal/llm-proxy/v1',
    );
  });

  it('names the token variable instead of carrying a credential', () => {
    const doc = buildPiModelsJson('http://127.0.0.1:1/v1', 'town-workhorse');
    // pi interpolates `$VAR` from the environment; the file itself holds no key.
    expect(doc.providers['town-proxy'].apiKey).toBe('$' + PROXY_TOKEN_ENV);
    expect(doc.providers['town-proxy'].apiKey).toBe('$TOWN_PROXY_TOKEN');
  });

  it('includes the selected model with contextWindow and maxTokens', () => {
    const doc = buildPiModelsJson('http://127.0.0.1:1/v1', 'town-workhorse', {
      contextWindow: 200_000,
      maxTokens: 4096,
    });
    expect(doc.providers['town-proxy'].models).toHaveLength(1);
    expect(doc.providers['town-proxy'].models[0]).toEqual({
      id: 'town-workhorse',
      name: 'town-workhorse',
      contextWindow: 200_000,
      maxTokens: 4096,
    });
  });

  it('every entry carries the two limits, even when the caller knows neither', () => {
    const doc = buildPiModelsJson('http://127.0.0.1:1/v1', 'some-model');
    const entry = doc.providers['town-proxy'].models[0]!;
    // An entry with only `id` makes pi fall back to a catalogue that lacks the
    // town's ids, so both fields must always be present and numeric.
    expect(Number.isInteger(entry.contextWindow)).toBe(true);
    expect(Number.isInteger(entry.maxTokens)).toBe(true);
    expect(entry.contextWindow).toBeGreaterThan(0);
    expect(entry.maxTokens).toBeGreaterThan(0);
  });

  it('serialises to JSON with the model id pi looks up', async () => {
    const dir = await makeTempDir();
    const doc = buildPiModelsJson('http://127.0.0.1:1/v1', 'town-workhorse');
    const file = path.join(dir, 'models.json');
    await fs.writeFile(file, JSON.stringify(doc, null, 2));

    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    const ids = raw.providers['town-proxy']!.models.map((m) => m.id);
    expect(ids).toContain('town-workhorse');
  });
});
