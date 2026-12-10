import { describe, expect, it } from 'vitest';

import { applyTelegramIntent, startTelegramIntake } from './telegram-intake.js';

describe('startTelegramIntake decisions', () => {
  it('does not start when there is no Telegram channel', () => {
    const handle = startTelegramIntake({
      channels: [{ kind: 'FEISHU', enabled: true, secretAlias: 'a' }],
      tokenFor: () => 'tok',
      onIntent: async () => 'ok',
      onError: () => undefined,
    });
    expect(handle).toBeNull();
  });

  it('does not start when a public callback URL is configured', () => {
    const handle = startTelegramIntake({
      channels: [
        { kind: 'TELEGRAM', enabled: true, secretAlias: 'a', callbackUrl: 'https://x/y' },
      ],
      tokenFor: () => 'tok',
      onIntent: async () => 'ok',
      onError: () => undefined,
    });
    expect(handle).toBeNull();
  });

  it('does not start when the channel is disabled or the secret is missing', () => {
    expect(
      startTelegramIntake({
        channels: [{ kind: 'TELEGRAM', enabled: false, secretAlias: 'a' }],
        tokenFor: () => 'tok',
        onIntent: async () => 'ok',
        onError: () => undefined,
      }),
    ).toBeNull();
    expect(
      startTelegramIntake({
        channels: [{ kind: 'TELEGRAM', enabled: true, secretAlias: 'a' }],
        tokenFor: () => null,
        onIntent: async () => 'ok',
        onError: () => undefined,
      }),
    ).toBeNull();
  });

  it('refuses to start when the secret resolves to an empty token', () => {
    const handle = startTelegramIntake({
      channels: [
        {
          kind: 'TELEGRAM',
          enabled: true,
          secretAlias: 'a',
          mode: 'POLLING',
          callbackUrl: 'https://x/y',
        },
      ],
      // An empty token is not a token: nothing can authenticate, so the poller
      // must not start and burn rate limit on 401s.
      tokenFor: () => '',
      onIntent: async () => 'ok',
      onError: () => undefined,
      apiBase: 'http://127.0.0.1:1',
    });
    expect(handle).toBeNull();
  });

  it('starts when polling is explicit and a token exists', () => {
    const handle = startTelegramIntake({
      channels: [{ kind: 'TELEGRAM', enabled: true, secretAlias: 'a', mode: 'POLLING' }],
      tokenFor: () => 'tok',
      onIntent: async () => 'ok',
      onError: () => undefined,
      apiBase: 'http://127.0.0.1:1',
    });
    expect(handle).not.toBeNull();
    handle?.stop();
  });
});

describe('applyTelegramIntent', () => {
  it('queues a directive for chat text', async () => {
    const queued: string[] = [];
    const detail = await applyTelegramIntent(
      { kind: 'CHAT', text: '查一下账本' },
      {
        queueDirective: async (text) => {
          queued.push(text);
        },
        decideApproval: async () => true,
      },
    );
    expect(queued).toEqual(['查一下账本']);
    expect(detail).toBe('directive queued');
  });

  it('decides an approval, and reports an already-settled one honestly', async () => {
    const applied = await applyTelegramIntent(
      { kind: 'APPROVE', approvalId: 'ap-1' },
      { queueDirective: async () => undefined, decideApproval: async () => true },
    );
    expect(applied).toBe('approval approve');

    const stale = await applyTelegramIntent(
      { kind: 'REJECT', approvalId: 'ap-1' },
      { queueDirective: async () => undefined, decideApproval: async () => false },
    );
    expect(stale).toBe('approval already settled');
  });

  it('ignores an intent with no action', async () => {
    expect(
      await applyTelegramIntent(
        { kind: 'APPROVE' },
        { queueDirective: async () => undefined, decideApproval: async () => true },
      ),
    ).toBe('ignored');
  });
});
