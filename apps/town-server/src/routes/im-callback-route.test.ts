import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerImRoutes } from './im.routes.js';

function appWithSecret(secret: string) {
  const app = Fastify();
  const events: Array<Record<string, unknown>> = [];
  const alerts: string[] = [];
  const ctx = {
    configStore: {
      getValue: vi.fn(async (key: string) => {
        if (key === 'im.channels') return [{ kind: 'FEISHU', secretAlias: 'im-secret' }];
        return null;
      }),
    },
    vaultCipher: {
      readAll: () => ({ 'im-secret': secret }),
      hasSecret: () => true,
    },
    scrubber: { scrub: (v: string) => v },
    eventQueue: {
      enqueueEvent: vi.fn(async (_pool: unknown, input: Record<string, unknown>) => {
        events.push(input);
      }),
    },
    wsHub: { publishAlert: (_kind: string, frame: Record<string, unknown>) => alerts.push(String(frame['reason'])) },
    pool: {},
  };
  registerImRoutes(app, ctx as never);
  return { app, events, alerts };
}

describe('IM callback route', () => {
  it('verifies the HMAC over the exact bytes, including whitespace Fastify would drop', async () => {
    const secret = 'im-signing-secret';
    const { app, events } = appWithSecret(secret);
    const raw = '{"text": "hello from chat"}';
    const signature = createHmac('sha256', secret).update(raw, 'utf8').digest('hex');

    const res = await app.inject({
      method: 'POST',
      url: '/api/im/callback/FEISHU',
      headers: {
        'content-type': 'application/json',
        'x-town-signature': 'sha256=' + signature,
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, handled: 'CHAT', queuedFor: 'mayor' });
    expect(events).toHaveLength(1);
    expect(events[0]!['payload']).toMatchObject({ directiveText: 'hello from chat', fromIm: 'FEISHU' });
    await app.close();
  });

  it('still rejects a signature computed over different bytes', async () => {
    const { app, events } = appWithSecret('im-signing-secret');
    const signature = createHmac('sha256', 'im-signing-secret')
      .update('{"text":"hello from chat"}', 'utf8')
      .digest('hex');

    const res = await app.inject({
      method: 'POST',
      url: '/api/im/callback/FEISHU',
      headers: {
        'content-type': 'application/json',
        'x-town-signature': signature,
      },
      payload: '{"text": "hello from chat"}',
    });

    expect(res.statusCode).toBe(401);
    expect(events).toHaveLength(0);
    await app.close();
  });
});
