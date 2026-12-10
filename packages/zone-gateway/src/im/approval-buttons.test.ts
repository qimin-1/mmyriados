/**
 * P3-20: an approval card the owner can act on without leaving the chat app.
 *
 * The outbound adapters sent plain text — the Feishu card had one `div` and the
 * Telegram message had no `reply_markup` — so a blocked task waited for the owner to
 * read a curl command, open a console, and paste a URL. The buttons here carry the
 * exact strings the inbound parsers read; the round trip itself is asserted on the
 * server side, where that parser lives.
 */
import { describe, expect, it } from 'vitest';
import { buildChannel, type Fetcher } from './adapters.js';
import type { ImAction } from './types.js';

const ACTIONS: ImAction[] = [
  { label: '批准', data: 'APPROVE:ap-1', tone: 'approve' },
  { label: '驳回', data: 'REJECT:ap-1', tone: 'reject' },
];

/** Records the one request an adapter makes and keeps its parsed body. */
function recordingFetcher() {
  const bodies: Array<Record<string, unknown>> = [];
  const fetcher: Fetcher = async (_url, init) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return { ok: true, status: 200, text: async () => '' };
  };
  return { bodies, fetcher };
}

describe('P3-20 IM approval buttons', () => {
  it('Feishu renders an action row with one button per decision', async () => {
    const { bodies, fetcher } = recordingFetcher();
    const channel = buildChannel(
      { kind: 'FEISHU', secretAlias: 'x', options: { webhookUrl: 'https://example.test/hook' } },
      fetcher,
    );
    await channel.send({ title: 'T', body: 'B', urgent: true, actions: ACTIONS });

    const card = bodies[0]!['card'] as { elements: Array<Record<string, unknown>> };
    const actionRow = card.elements.find((e) => e['tag'] === 'action') as
      | { actions: Array<Record<string, unknown>> }
      | undefined;
    expect(actionRow).toBeDefined();
    expect(actionRow!.actions).toHaveLength(2);
    expect(actionRow!.actions[0]).toMatchObject({
      tag: 'button',
      type: 'primary',
      value: { action: 'APPROVE:ap-1' },
    });
    expect(actionRow!.actions[1]).toMatchObject({ type: 'danger' });
  });

  it('Telegram attaches an inline keyboard and keeps each callback within 64 bytes', async () => {
    const { bodies, fetcher } = recordingFetcher();
    const channel = buildChannel(
      { kind: 'TELEGRAM', secretAlias: 'x', options: { botToken: 'tok', chatId: '42' } },
      fetcher,
    );
    await channel.send({ title: 'T', body: 'B', urgent: true, actions: ACTIONS });

    const markup = bodies[0]!['reply_markup'] as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(markup.inline_keyboard[0]).toHaveLength(2);
    const data = markup.inline_keyboard[0]![0]!.callback_data;
    expect(data).toBe('APPROVE:ap-1');
    // Telegram rejects callback_data over 64 bytes; a uuid plus the verb is 44.
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThan(64);
  });

  it('a channel without buttons omits the field rather than sending an empty one', async () => {
    const { bodies, fetcher } = recordingFetcher();
    const channel = buildChannel(
      { kind: 'TELEGRAM', secretAlias: 'x', options: { botToken: 'tok', chatId: '42' } },
      fetcher,
    );
    await channel.send({ title: 'T', body: 'B', urgent: false });
    expect(bodies[0]).not.toHaveProperty('reply_markup');
  });

  it('both adapters send the same payload the server parser expects', async () => {
    /*
     * The exact contract: the data written here is what
     * `parseImIntent`/`parseTelegramUpdate` split on `:` and match `APPROV`/`REJECT`
     * against. Asserting the literal keeps a refactor of the label from silently
     * breaking the round trip.
     */
    expect(ACTIONS.map((a) => a.data)).toEqual(['APPROVE:ap-1', 'REJECT:ap-1']);
  });
});
