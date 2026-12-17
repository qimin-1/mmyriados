import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeAssistantService } from './home-assistant-service.js';

function makeService(config: unknown, token = 'fixture-token') {
  return new HomeAssistantService({
    pool: {} as never,
    configStore: {
      getValue: vi.fn(async () => config),
      patchConfig: vi.fn(async () => undefined),
    },
    vaultCipher: { readAll: (): Record<string, string> => (token ? { ha_token: token } : {}) },
    scrubber: { scrub: (input: string) => input },
    onAlert: () => undefined,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HomeAssistantService.executeServiceCall', () => {
  it('POSTs the entity to the derived REST base with the vault token', async () => {
    const fetchMock = vi.fn(async () => new Response('[{"entity_id":"switch.kitchen"}]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeService({
      enabled: true,
      url: 'ws://192.168.1.20:8123/api/websocket',
      tokenAlias: 'ha_token',
    });

    const result = await service.executeServiceCall({
      domain: 'switch',
      service: 'toggle',
      entityId: 'switch.kitchen',
    });

    expect(result).toEqual({ ok: true, response: '[{"entity_id":"switch.kitchen"}]' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://192.168.1.20:8123/api/services/switch/toggle');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer fixture-token');
    expect(JSON.parse(String(init.body))).toEqual({ entity_id: 'switch.kitchen' });
  });

  it('reports a refused upstream call with its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    const service = makeService({
      enabled: true,
      url: 'http://192.168.1.20:8123',
      tokenAlias: 'ha_token',
    });

    const result = await service.executeServiceCall({
      domain: 'light',
      service: 'turn_on',
      entityId: 'light.kitchen',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('HA_REJECTED');
      expect(result.status).toBe(502);
      expect(result.upstreamStatus).toBe(401);
    }
  });

  it('refuses a missing config or token before any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const missingConfig = await makeService(null).executeServiceCall({
      domain: 'light',
      service: 'turn_on',
      entityId: 'light.kitchen',
    });
    expect(missingConfig.ok).toBe(false);
    if (!missingConfig.ok) expect(missingConfig.error).toBe('HA_NOT_CONFIGURED');

    const missingToken = await makeService(
      { enabled: true, url: 'http://192.168.1.20:8123', tokenAlias: 'ha_token' },
      '',
    ).executeServiceCall({ domain: 'light', service: 'turn_on', entityId: 'light.kitchen' });
    expect(missingToken.ok).toBe(false);
    if (!missingToken.ok) expect(missingToken.error).toBe('NO_TOKEN');

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
