import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static contract check: every visual frame the front end listens for must have
 * a producer in the server.
 *
 * This exists because the session bridge was published asymmetrically: the
 * executor emitted `SESSION_CONNECTING` and never `SESSION_CONNECTED` or
 * `SESSION_DISCONNECTED`, while the 3D scene listened for all three. The bridge
 * therefore stayed in its "connecting" state and nothing in typecheck, lint or
 * the runtime test suite noticed — the frames are plain strings.
 *
 * Since 2026-12-15 the only console is the V7.2 one, which compares received
 * envelopes with `kind === 'NAME'` (`kind` is derived from `type`/`eventType`).
 * Keepalive tokens (PING/PONG/HEARTBEAT) are not visual frames.
 */

const SERVER_SRC = path.resolve(__dirname, '..');
const WEB_SRC = path.resolve(__dirname, '../../../town-web-v72/src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const KEEPALIVE = new Set(['PING', 'PONG', 'HEARTBEAT']);

/** Frame names the V7.2 client compares against, e.g. `kind === 'X'`. */
function consumedFrames(): Set<string> {
  const found = new Set<string>();
  const pattern = /\bkind\s*===\s*'([A-Z][A-Z0-9_]+)'/g;
  for (const file of walk(WEB_SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (!name || KEEPALIVE.has(name)) continue;
      found.add(name);
    }
  }
  return found;
}

/** Frame names the server publishes, through a helper or a direct envelope. */
function producedFrames(): Set<string> {
  const found = new Set<string>();
  const patterns = [
    /publish\w*\(\s*'([A-Z][A-Z0-9_]+)'/g,
    /nextEnvelope\(\s*'[^']*'\s*,\s*'([A-Z][A-Z0-9_]+)'/g,
    /\b(?:let|const|var)\s+type\s*=\s*'([A-Z][A-Z0-9_]+)'/g,
    /\btype\s*=\s*'([A-Z][A-Z0-9_]+)'/g,
  ];
  for (const file of walk(SERVER_SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        if (match[1]) found.add(match[1]);
      }
    }
  }
  return found;
}

describe('websocket frame contract', () => {
  it('produces every frame the client consumes', () => {
    const consumed = [...consumedFrames()].sort();
    const produced = producedFrames();
    expect(consumed.length).toBeGreaterThan(0);

    const missing = consumed.filter((name) => !produced.has(name));
    expect(missing).toEqual([]);
  });

  it('publishes both halves of the session bridge', () => {
    const produced = producedFrames();
    expect(produced.has('SESSION_CONNECTING')).toBe(true);
    expect(produced.has('SESSION_CONNECTED')).toBe(true);
    expect(produced.has('SESSION_DISCONNECTED')).toBe(true);
  });
});
