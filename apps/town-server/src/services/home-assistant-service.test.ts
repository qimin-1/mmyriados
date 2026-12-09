import { describe, expect, it, vi } from 'vitest';

import { HomeAssistantService } from './home-assistant-service.js';

/** Routes statements by substring, the same pattern the other service tests use. */
function fakePool(routes: ReadonlyArray<[string, Array<Record<string, unknown>>]>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    calls.push({ sql, ...(values ? { values } : {}) });
    const hit = routes.find(([needle]) => sql.includes(needle));
    if (!hit) throw new Error(`unexpected SQL in test: ${sql.slice(0, 60)}`);
    return { rows: hit[1], rowCount: hit[1].length };
  });
  return { pool: { query } as never, calls };
}

function build(overrides: {
  config?: unknown;
  autonomyMode?: string;
  vault?: Record<string, string>;
} = {}) {
  const config = overrides.config === undefined ? null : overrides.config;
  const patches: Array<{ key: string; value: unknown }> = [];
  const alerts: Array<{ level: string; reason: string }> = [];
  const { pool, calls } = fakePool([
    ['INSERT INTO approval_requests', []],
    ['UPDATE perception_hot_states', []],
    ['SELECT device_id, online_status', [{ device_id: 'ha:sensor.a', online_status: 'ONLINE' }]],
  ]);
  const service = new HomeAssistantService({
    pool,
    configStore: {
      getValue: async (key) => {
        if (key === 'global.autonomy_mode') return overrides.autonomyMode ?? 'FULL_OPEN_SANDBOX';
        return config;
      },
      patchConfig: async (key, value) => {
        patches.push({ key, value });
      },
    },
    vaultCipher: { readAll: () => overrides.vault ?? {} },
    scrubber: { scrub: (text) => text },
    onAlert: (level, reason) => alerts.push({ level, reason }),
    createSocket: () => {
      throw new Error('not used in this test');
    },
    scheduleReconnect: () => undefined,
  });
  return { service, calls, patches, alerts };
}

describe('HomeAssistantService.readConfig', () => {
  it('returns disabled defaults when nothing is saved', async () => {
    const { service } = build({ config: null });
    expect(await service.readConfig()).toEqual({
      enabled: false,
      url: '',
      tokenAlias: 'ha_long_lived_token',
    });
  });

  it('treats a malformed saved value as unconfigured rather than crashing', async () => {
    const { service } = build({ config: 'nonsense' });
    expect((await service.readConfig()).enabled).toBe(false);
  });
});

describe('HomeAssistantService.saveConfig', () => {
  it('refuses to enable when the vault alias does not exist', async () => {
    const { service, patches } = build({ vault: {} });
    const result = await service.saveConfig({
      enabled: true,
      url: 'ws://ha.local:8123/api/websocket',
      tokenAlias: 'ha_token',
      updatedBy: 'owner',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('ha_token');
    // Nothing was written, so a failed save cannot leave a half-configured row.
    expect(patches).toHaveLength(0);
  });

  it('refuses a non-socket URL before touching config', async () => {
    const { service, patches } = build({ vault: { ha_token: 'sekrit-value' } });
    const result = await service.saveConfig({
      enabled: true,
      url: 'http://ha.local:8123/',
      tokenAlias: 'ha_token',
      updatedBy: 'owner',
    });
    expect(result.ok).toBe(false);
    expect(patches).toHaveLength(0);
  });

  it('saves the alias and no token when disabling', async () => {
    const { service, patches } = build({ vault: { ha_token: 'sekrit-value' } });
    const result = await service.saveConfig({
      enabled: false,
      url: '',
      tokenAlias: 'ha_token',
      updatedBy: 'owner',
    });
    expect(result.ok).toBe(true);
    expect(patches).toEqual([
      { key: 'perception.home_assistant', value: { enabled: false, url: '', tokenAlias: 'ha_token' } },
    ]);
    /*
     * The saved value must never contain the token itself. The assertion checks
     * the exact secret, not a substring: `ha_token`, the alias, legitimately
     * contains `tok`, so a substring test failed on correct data.
     */
    expect(JSON.stringify(patches[0]?.value)).not.toContain('sekrit-value');
  });
});

describe('HomeAssistantService.decideServiceCall', () => {
  it('allows an actuating call in the open sandbox', async () => {
    const { service, calls } = build({ autonomyMode: 'FULL_OPEN_SANDBOX' });
    const decision = await service.decideServiceCall({
      domain: 'light',
      service: 'turn_on',
      entityId: 'light.kitchen',
      requestedBy: 'owner',
    });
    expect(decision.outcome).toBe('ALLOWED');
    expect(calls).toHaveLength(0);
  });

  it('parks the same call in a guarded mode, as a PROD_CONFIG approval', async () => {
    const { service, calls } = build({ autonomyMode: 'STRICT_SUPERVISED' });
    const decision = await service.decideServiceCall({
      domain: 'light',
      service: 'turn_on',
      entityId: 'light.kitchen',
      requestedBy: 'owner',
    });
    expect(decision.outcome).toBe('PARKED');
    expect(decision.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    const insert = calls.find((c) => c.sql.includes('INSERT INTO approval_requests'));
    expect(insert?.values?.[4]).toBeUndefined(); // risk category is literal in SQL
    expect(insert?.sql).toContain('PROD_CONFIG');
  });

  it('parks in BALANCED_GUARDED too', async () => {
    const { service } = build({ autonomyMode: 'BALANCED_GUARDED' });
    const decision = await service.decideServiceCall({
      domain: 'switch',
      service: 'turn_off',
      entityId: 'switch.heater',
      requestedBy: 'owner',
    });
    expect(decision.outcome).toBe('PARKED');
  });
});

describe('HomeAssistantService.stop', () => {
  it('marks every bridge entity offline, because a stopped bridge is not listening', async () => {
    const { service, calls } = build();
    service.stop();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls.some((c) => c.sql.includes("online_status = 'OFFLINE'"))).toBe(true);
  });
});
