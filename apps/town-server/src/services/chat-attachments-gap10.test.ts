/**
 * Gap 10 — an attachment was base64 in a JSON column and nothing else.
 *
 * The browser read a dropped file, put the bytes in `attachments_json`, and the prompt the
 * model received contained only the owner's text. No Depot upload route existed for a chat
 * attachment, so `depot://sha256:…` was never produced and a bubble could show `📦 name`
 * for a file that existed nowhere.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  attachmentsPromptBlock,
  ingestAttachments,
  storeAttachment,
  type ResolvedAttachment,
} from './chat-attachments.js';

/** A depot that records what was stored and returns a content-addressed URI. */
function fakeDepot() {
  const stored: Array<{ fileName: string; mimeType: string; bytes: number }> = [];
  const depot = {
    putArtifact: vi.fn(async (input: { fileName: string; mimeType: string; buffer?: Buffer }) => {
      const bytes = input.buffer?.byteLength ?? 0;
      stored.push({ fileName: input.fileName, mimeType: input.mimeType, bytes });
      // A stable pseudo-hash per content, so de-duplication is visible to the caller.
      const digest = Buffer.from(input.buffer ?? Buffer.alloc(0))
        .toString('base64')
        .slice(0, 12)
        .replace(/[^a-z0-9]/gi, '0')
        .toLowerCase();
      return {
        artifactUri: `depot://sha256:${digest}`,
        sha256Hash: digest,
        storageRelPath: digest,
      };
    }),
  };
  return { depot: depot as never, stored };
}

const PNG_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

describe('storing one attachment', () => {
  it('writes the decoded bytes and returns the depot reference', async () => {
    const { depot, stored } = fakeDepot();
    const result = await storeAttachment(
      depot,
      { name: 'shot.png', mime: 'image/png', dataBase64: PNG_BASE64 },
      { zoneId: 'zone.a' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.uri).toMatch(/^depot:\/\/sha256:/);
    expect(stored).toHaveLength(1);
    // The data-URL prefix is stripped before decoding: the stored file is the PNG, not the
    // ASCII of `data:image/png;base64,`.
    expect(stored[0]!.bytes).toBeLessThan(PNG_BASE64.length);
    expect(stored[0]!.bytes).toBeGreaterThan(10);
  });

  it('extracts only the hash from a depot URI that carries a filename', async () => {
    // Measured shape: `depot://sha256:<64 hex>/<file>`. Stripping the prefix alone left
    // `…f3443/g9.png` as the hash, so any lookup by hash missed.
    const { depot } = fakeDepot();
    const hash = 'a'.repeat(64);
    const result = await storeAttachment(
      depot,
      { name: 'g9.png', mime: 'image/png', uri: `depot://sha256:${hash}/g9.png` },
      { zoneId: 'zone.a' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.sha256).toBe(hash);
  });

  it('passes an existing depot reference through without re-uploading', async () => {
    const { depot, stored } = fakeDepot();
    // A real hash is 64 hex characters; a short placeholder is not a depot URI.
    const hash = 'b'.repeat(64);
    const result = await storeAttachment(
      depot,
      { name: 'already.pdf', mime: 'application/pdf', uri: `depot://sha256:${hash}` },
      { zoneId: 'zone.a' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.uri).toBe(`depot://sha256:${hash}`);
    expect(result.attachment.sha256).toBe(hash);
    expect(stored).toHaveLength(0);
  });

  it('refuses an attachment with no content', async () => {
    const { depot } = fakeDepot();
    const result = await storeAttachment(depot, { name: 'empty.txt' }, { zoneId: 'zone.a' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('no content');
  });

  it('refuses an oversized attachment instead of writing it', async () => {
    const { depot, stored } = fakeDepot();
    // Just over the 8MB ceiling, in base64.
    const huge = Buffer.alloc(8 * 1024 * 1024 + 1024, 1).toString('base64');
    const result = await storeAttachment(
      depot,
      { name: 'huge.bin', mime: 'application/octet-stream', dataBase64: huge },
      { zoneId: 'zone.a' },
    );
    expect(result.ok).toBe(false);
    expect(stored).toHaveLength(0);
  });

  it('reports a depot failure rather than throwing into the request', async () => {
    const failing = {
      putArtifact: vi.fn(async () => {
        throw new Error('disk full');
      }),
    } as never;
    const result = await storeAttachment(
      failing,
      { name: 'x.bin', dataBase64: Buffer.from('hi').toString('base64') },
      { zoneId: 'zone.a' },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('disk full');
  });
});

describe('ingesting a message’s attachments', () => {
  it('stores every attachment and builds one prompt block', async () => {
    const { depot, stored } = fakeDepot();
    const result = await ingestAttachments(
      depot,
      [
        { name: 'a.png', mime: 'image/png', dataBase64: PNG_BASE64 },
        { name: 'b.txt', mime: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') },
      ],
      'zone.a',
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows).toHaveLength(2);
    expect(stored).toHaveLength(2);
    expect(result.promptBlock).toContain('a.png');
    expect(result.promptBlock).toContain('b.txt');
  });

  it('refuses the whole message when one attachment fails', async () => {
    // A partially stored message shows a file in the bubble that the model cannot open,
    // which is worse than a refusal the owner can act on.
    const { depot } = fakeDepot();
    const result = await ingestAttachments(
      depot,
      [
        { name: 'ok.png', mime: 'image/png', dataBase64: PNG_BASE64 },
        { name: 'empty.txt' },
      ],
      'zone.a',
    );
    expect(result.ok).toBe(false);
  });

  it('returns an empty block for a message with no attachments', async () => {
    const { depot } = fakeDepot();
    const result = await ingestAttachments(depot, [], 'zone.a');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows).toEqual([]);
    expect(result.promptBlock).toBe('');
  });
});

describe('the prompt block', () => {
  const one: ResolvedAttachment = {
    name: 'shot.png',
    mime: 'image/png',
    bytes: 1024,
    uri: 'depot://sha256:deadbeef',
    sha256: 'deadbeef',
  };

  it('names the file, its type, its size and its reference', () => {
    const block = attachmentsPromptBlock([one]);
    expect(block).toContain('shot.png');
    expect(block).toContain('image/png');
    expect(block).toContain('1024');
    expect(block).toContain('depot://sha256:deadbeef');
  });

  it('tells the model not to invent file contents', () => {
    // The failure this prevents: a model describing a screenshot it never read.
    expect(attachmentsPromptBlock([one])).toContain('不要凭空猜测');
  });

  it('is empty for no attachments, so the prompt is byte-identical otherwise', () => {
    expect(attachmentsPromptBlock([])).toBe('');
  });
});
