import { describe, expect, it, vi } from 'vitest';
import { ingestAttachments, storeAttachment } from './chat-attachments.js';

const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

function fakeDepot() {
  return {
    putArtifact: vi.fn(async (input: { fileName: string; buffer?: Buffer }) => {
      const sha = 'c'.repeat(64);
      return {
        artifactUri: `depot://sha256:${sha}/${input.fileName}`,
        sha256Hash: sha,
        storageRelPath: `${sha}/${input.fileName}`,
      };
    }),
  } as never;
}

describe('attachment sanity warnings', () => {
  it('flags a tiny placeholder image and duplicate content hashes', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ n: 2 }] })),
    };
    const result = await storeAttachment(
      fakeDepot(),
      { name: 'shot.png', mime: 'image/png', dataBase64: PNG_1X1 },
      { zoneId: 'zone.a', pool },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.warnings?.join(' ')).toContain('疑似占位图');
    expect(result.attachment.warnings?.join(' ')).toContain('哈希相同');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM depot_artifacts'),
      expect.any(Array),
    );
  });

  it('puts the warning into the prompt block the model reads', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [{ n: 1 }] })) };
    const result = await ingestAttachments(
      fakeDepot(),
      [{ name: 'shot.png', mime: 'image/png', dataBase64: PNG_1X1 }],
      'zone.a',
      { pool },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rows[0]?.warnings?.length).toBeGreaterThan(0);
    expect(result.promptBlock).toContain('疑似占位图');
    expect(result.promptBlock).toContain('哈希相同');
  });

  it('leaves a normal image without warnings', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [{ n: 0 }] })) };
    const result = await storeAttachment(
      fakeDepot(),
      { name: 'doc.txt', mime: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') },
      { zoneId: 'zone.a', pool },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment.warnings).toBeUndefined();
  });
});
