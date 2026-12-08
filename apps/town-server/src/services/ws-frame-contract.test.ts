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
 * The check is deliberately source-level: it asserts that for each frame name
 * appearing in the web client there is at least one `publish*('NAME'` call in
 * the server. It cannot prove the payload is right, but it does catch a frame
 * that is consumed and never produced, which is the failure that actually
 * happened.
 */

// This file sits in apps/town-server/src/services, so the server tree root is
// two levels up and the sibling web app is three.
const SERVER_SRC = path.resolve(__dirname, '..');
const WEB_SRC = path.resolve(__dirname, '../../../town-web/src');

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

/** Frame names the client compares against, e.g. `frame.type === 'X'`. */
function consumedFrames(): Set<string> {
  const found = new Set<string>();
  const pattern = /type\s*===\s*'([A-Z][A-Z0-9_]+)'/g;
  // `type` is overloaded in the client: message sender kinds ('USER'/'AGENT')
  // and React prop names also match. Only long SCREAMING_SNAKE names of the
  // shape the protocol uses (two or more underscore-separated words, or a known
  // single token) are frames.
  const NOT_FRAMES = new Set(['USER', 'AGENT', 'SYSTEM_EVENT']);
  for (const file of walk(WEB_SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (!name || NOT_FRAMES.has(name)) continue;
      found.add(name);
    }
  }
  return found;
}

/** Frame names the server publishes, through a helper or a direct envelope. */
function producedFrames(): Set<string> {
  const found = new Set<string>();
  // Three shapes count as production:
  //   publishX('NAME', ...)                       — the broadcast helpers
  //   nextEnvelope('chan', 'NAME', ...)           — envelopes built inline
  //   let type = 'NAME' / type = 'NAME'           — the cyberpulse batcher picks
  //                                                 its frame name into a local
  //                                                 and hands it to nextEnvelope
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
    expect(consumed.length).toBeGreaterThan(5);

    // Frames the client sends or only ever originates server-side are excluded
    // by construction: they never appear as a `type === '...'` comparison on a
    // received envelope, so they are not in `consumed`.
    const missing = consumed.filter((name) => !produced.has(name));
    expect(missing).toEqual([]);
  });

  it('publishes both halves of the session bridge', () => {
    // The specific regression this file was written for.
    const produced = producedFrames();
    expect(produced.has('SESSION_CONNECTING')).toBe(true);
    expect(produced.has('SESSION_CONNECTED')).toBe(true);
    expect(produced.has('SESSION_DISCONNECTED')).toBe(true);
  });
});
