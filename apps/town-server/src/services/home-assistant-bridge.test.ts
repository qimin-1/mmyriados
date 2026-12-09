import { describe, expect, it, vi } from 'vitest';

import {
  HomeAssistantBridge,
  parseStateChanged,
  validateHaUrl,
  type HaSocket,
} from './home-assistant-bridge.js';

/**
 * A socket a test can drive.
 *
 * The real bridge only uses four events and two methods, so a fake that stores
 * handlers and lets the test fire them covers the whole protocol without a
 * server or a timer.
 */
function fakeSocket() {
  // Loose handler signature: the fake stores whatever the bridge registers, and
  // the bridge registers four different handler shapes on one map.
  const handlers = new Map<string, Array<(arg?: never) => void>>();
  const sent: string[] = [];
  const on = (event: string, handler: (arg?: never) => void) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  };
  const socket = {
    send: (data: string) => {
      sent.push(data);
    },
    close: vi.fn(),
    on,
  } as unknown as HaSocket;
  return {
    socket,
    sent,
    fire: (event: string, arg?: unknown) => {
      for (const handler of handlers.get(event) ?? []) {
        (handler as (a?: unknown) => void)(arg);
      }
    },
  };
}

describe('validateHaUrl', () => {
  it('accepts ws and wss URLs', () => {
    expect(validateHaUrl('ws://homeassistant.local:8123/api/websocket').ok).toBe(true);
    expect(validateHaUrl('wss://ha.example.com/api/websocket').ok).toBe(true);
  });

  it('refuses http, which is the REST scheme, not the socket one', () => {
    const result = validateHaUrl('http://homeassistant.local:8123/api/websocket');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('ws://');
  });

  it('refuses a string that is not a URL at all', () => {
    expect(validateHaUrl('homeassistant.local').ok).toBe(false);
  });
});

describe('parseStateChanged', () => {
  it('reads entity, state and attributes out of a real event frame', () => {
    const event = parseStateChanged({
      id: 1,
      type: 'event',
      event: {
        event_type: 'state_changed',
        data: {
          entity_id: 'sensor.fridge_temp',
          new_state: {
            entity_id: 'sensor.fridge_temp',
            state: '4.5',
            last_changed: '2026-12-09T10:00:00Z',
            attributes: { unit_of_measurement: '°C', friendly_name: '冰箱温度' },
          },
        },
      },
    });
    expect(event).not.toBeNull();
    expect(event?.entityId).toBe('sensor.fridge_temp');
    expect(event?.state).toBe('4.5');
    expect(event?.friendlyName).toBe('冰箱温度');
    expect(event?.attributes['unit_of_measurement']).toBe('°C');
  });

  it('treats a removed entity as an unavailable state rather than dropping it', () => {
    const event = parseStateChanged({
      type: 'event',
      event: { data: { entity_id: 'light.kitchen', new_state: null } },
    });
    expect(event?.state).toBe('unavailable');
  });

  it('returns null for a result ack, which is not a state change', () => {
    expect(parseStateChanged({ id: 1, type: 'result', success: true })).toBeNull();
  });

  it('returns null for a frame naming no entity', () => {
    expect(parseStateChanged({ type: 'event', event: { data: {} } })).toBeNull();
    expect(parseStateChanged('not json')).toBeNull();
    expect(parseStateChanged(null)).toBeNull();
  });
});

describe('HomeAssistantBridge protocol', () => {
  function build(overrides: {
    token?: string | null;
    onState?: (e: { entityId: string; lastChanged: string }) => void;
  } = {}) {
    const fake = fakeSocket();
    const alerts: Array<{ level: string; reason: string }> = [];
    const bridge = new HomeAssistantBridge({
      url: 'ws://ha.local:8123/api/websocket',
      tokenAlias: 'ha_token',
      resolveToken: async () => (overrides.token === undefined ? 'secret-token' : overrides.token),
      onState: (event) => {
        overrides.onState?.({ entityId: event.entityId, lastChanged: event.lastChanged });
      },
      onAlert: (level, reason) => alerts.push({ level, reason }),
      createSocket: () => fake.socket,
      // Never actually reconnect during a test.
      scheduleReconnect: () => undefined,
    });
    return { bridge, fake, alerts };
  }

  it('sends the token only after auth_required, then subscribes', async () => {
    const { bridge, fake } = build();
    await bridge.start();
    expect(fake.sent).toHaveLength(0);

    fake.fire('open');
    fake.fire('message', JSON.stringify({ type: 'auth_required', ha_version: '2026.1' }));
    expect(JSON.parse(fake.sent[0]!)).toEqual({ type: 'auth', access_token: 'secret-token' });

    fake.fire('message', JSON.stringify({ type: 'auth_ok', ha_version: '2026.1' }));
    expect(JSON.parse(fake.sent[1]!)).toMatchObject({ type: 'subscribe_events', event_type: 'state_changed' });

    fake.fire('message', JSON.stringify({ id: 1, type: 'result', success: true }));
    expect(bridge.status().state).toBe('SUBSCRIBED');
    bridge.stop();
  });

  it('stops permanently on auth_invalid instead of re-offering the same token', async () => {
    const { bridge, fake, alerts } = build();
    await bridge.start();
    fake.fire('message', JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token' }));

    expect(bridge.status().state).toBe('STOPPED');
    expect(alerts.some((a) => a.level === 'error' && a.reason.includes('auth_invalid'))).toBe(true);
    // A stopped bridge must not answer another auth_required.
    const before = fake.sent.length;
    fake.fire('message', JSON.stringify({ type: 'auth_required' }));
    expect(fake.sent.length).toBe(before);
  });

  it('does not start at all when the vault has no token, and says which alias', async () => {
    const { bridge, alerts } = build({ token: null });
    await bridge.start();
    expect(bridge.status().state).toBe('STOPPED');
    expect(alerts.some((a) => a.reason.includes('ha_token'))).toBe(true);
  });

  it('delivers a state change once and drops a stale retransmit', async () => {
    const seen: string[] = [];
    const { bridge, fake } = build({ onState: (e) => seen.push(`${e.entityId}@${e.lastChanged}`) });
    await bridge.start();
    fake.fire('message', JSON.stringify({ type: 'auth_ok' }));
    fake.fire('message', JSON.stringify({ id: 1, type: 'result', success: true }));

    const frame = (lastChanged: string) =>
      JSON.stringify({
        type: 'event',
        event: {
          data: {
            entity_id: 'sensor.fridge_temp',
            new_state: { state: '4.5', last_changed: lastChanged, attributes: {} },
          },
        },
      });

    fake.fire('message', frame('2026-12-09T10:05:00Z'));
    // A HA snapshot resend can arrive out of order after a reconnect.
    fake.fire('message', frame('2026-12-09T10:00:00Z'));
    fake.fire('message', frame('2026-12-09T10:06:00Z'));

    expect(seen).toEqual([
      'sensor.fridge_temp@2026-12-09T10:05:00Z',
      'sensor.fridge_temp@2026-12-09T10:06:00Z',
    ]);
    expect(bridge.status().entityCount).toBe(1);
    bridge.stop();
  });

  it('reports a failed subscription rather than pretending to be subscribed', async () => {
    const { bridge, fake, alerts } = build();
    await bridge.start();
    fake.fire('message', JSON.stringify({ type: 'auth_ok' }));
    fake.fire('message', JSON.stringify({ id: 1, type: 'result', success: false, error: { code: 'x' } }));

    expect(bridge.status().state).toBe('BACKOFF');
    expect(alerts.some((a) => a.reason.includes('订阅失败'))).toBe(true);
    expect(fake.socket.close).toHaveBeenCalled();
  });

  it('keeps streaming when one state write throws', async () => {
    const seen: string[] = [];
    let first = true;
    const fake = fakeSocket();
    const alerts: string[] = [];
    const bridge = new HomeAssistantBridge({
      url: 'ws://ha.local:8123/api/websocket',
      tokenAlias: 't',
      resolveToken: async () => 'tok',
      onState: (event) => {
        if (first) {
          first = false;
          throw new Error('db down');
        }
        seen.push(event.entityId);
      },
      onAlert: (_level, reason) => alerts.push(reason),
      createSocket: () => fake.socket,
      scheduleReconnect: () => undefined,
    });
    await bridge.start();
    fake.fire('message', JSON.stringify({ type: 'auth_ok' }));
    fake.fire('message', JSON.stringify({ id: 1, type: 'result', success: true }));

    const frame = (entity: string, stamp: string) =>
      JSON.stringify({
        type: 'event',
        event: { data: { entity_id: entity, new_state: { state: 'on', last_changed: stamp, attributes: {} } } },
      });
    fake.fire('message', frame('sensor.a', '2026-12-09T10:00:00Z'));
    fake.fire('message', frame('sensor.b', '2026-12-09T10:00:01Z'));

    // Let the async handlers settle.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seen).toEqual(['sensor.b']);
    expect(alerts.some((a) => a.includes('状态写入失败'))).toBe(true);
    bridge.stop();
  });
});
