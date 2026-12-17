import { describe, expect, it } from 'vitest';
import { buildChannel } from '@ai-town/zone-gateway';
import { withResolvedImSecret } from './im-channel-secret.js';

describe('withResolvedImSecret', () => {
  it('maps webhook providers to webhookUrl while keeping stored options', () => {
    for (const kind of ['FEISHU', 'WECOM', 'DINGTALK'] as const) {
      const options = withResolvedImSecret(kind, 'https://hook.example/x', { label: 'ops' });
      expect(options).toEqual({ label: 'ops', webhookUrl: 'https://hook.example/x' });
    }
  });

  it('maps a Telegram vault value to botToken and sends through the bot API', async () => {
    const options = withResolvedImSecret('TELEGRAM', 'tok-123', { chatId: '42' });
    expect(options).toEqual({ chatId: '42', botToken: 'tok-123' });
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const channel = buildChannel(
      { kind: 'TELEGRAM', secretAlias: 'tg', options },
      async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
        return { ok: true, status: 200, text: async () => '' };
      },
    );
    const result = await channel.send({ title: 'T', body: 'B', urgent: true });
    expect(result.ok).toBe(true);
    expect(seen[0]!.url).toBe('https://api.telegram.org/bottok-123/sendMessage');
    expect(seen[0]!.body['chat_id']).toBe('42');
  });

  it('maps a Bark vault value to deviceKey and posts to the configured server', async () => {
    const options = withResolvedImSecret('BARK', 'device-key', { serverUrl: 'https://bark.example' });
    expect(options).toEqual({ serverUrl: 'https://bark.example', deviceKey: 'device-key' });
    const urls: string[] = [];
    const channel = buildChannel(
      { kind: 'BARK', secretAlias: 'bark', options },
      async (url) => {
        urls.push(url);
        return { ok: true, status: 200, text: async () => '' };
      },
    );
    const result = await channel.send({ title: 'T', body: 'B', urgent: false });
    expect(result.ok).toBe(true);
    expect(urls[0]).toBe('https://bark.example/device-key');
  });
});
