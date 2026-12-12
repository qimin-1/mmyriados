/**
 * The attachment announcement and the card that consumes it must agree on shape.
 *
 * Measured: the server published the request's raw `{name,mime,dataBase64}` while
 * the card read store rows (`uri`,`mime`), so a fresh paste produced a card with
 * no link and no thumbnail until the page reloaded from the message list.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { useRichFrames } from './rich-frames.js';

const HASH = 'a'.repeat(64);

beforeEach(() => {
  useRichFrames.setState({ items: [], activeWarRoom: null } as never);
});

describe('CHAT_ATTACHMENT cards', () => {
  it('builds a fetchable depot link from a stored attachment row', () => {
    useRichFrames.getState().apply('CHAT_ATTACHMENT', {
      mode: 'SIDEBAND',
      attachments: [
        { name: 'v1.png', mime: 'image/png', uri: `depot://sha256:${HASH}/v1.png`, bytes: 79 },
      ],
    });

    const item = useRichFrames.getState().items[0]!;
    expect(item.href).toBe(`/api/depot/file/${HASH}/v1.png`);
    expect(item.imageHref).toBe(item.href);
  });

  it('still accepts the older fileName/mimeType/depotUri shape', () => {
    useRichFrames.getState().apply('CHAT_ATTACHMENT', {
      attachments: [
        { fileName: 'old.png', mimeType: 'image/png', depotUri: `depot://sha256:${HASH}/old.png` },
      ],
    });

    const item = useRichFrames.getState().items[0]!;
    expect(item.href).toBe(`/api/depot/file/${HASH}/old.png`);
  });

  it('leaves a plain text attachment without an image preview', () => {
    useRichFrames.getState().apply('CHAT_ATTACHMENT', {
      attachments: [
        { name: 'notes.txt', mime: 'text/plain', uri: `depot://sha256:${HASH}/notes.txt` },
      ],
    });

    const item = useRichFrames.getState().items[0]!;
    expect(item.href).toBe(`/api/depot/file/${HASH}/notes.txt`);
    expect(item.imageHref).toBeNull();
  });
});
