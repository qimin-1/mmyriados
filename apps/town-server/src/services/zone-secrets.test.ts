/**
 * P0-4: a zone sees only the secrets its manifest declares AND the vault
 * authorises.
 *
 * Two independent gates, because either one alone is bypassable:
 *
 *   * the manifest gate stops a zone from naming any alias it likes in a tool
 *     payload — the aliases come from the zone's registered manifest row;
 *   * the vault gate stops a manifest from granting itself a secret the operator
 *     shared with a different zone.
 *
 * The tests below use a fake vault and a fake pool: what is under test is the
 * filtering decision, not the storage.
 */
import { describe, expect, it, vi } from 'vitest';
import { envNameForAlias, resolveZoneSecrets } from './zone-secrets.js';

/** Manifest row provider: one zone, one declared alias list. */
function poolWith(manifest: Record<string, unknown> | null) {
  return {
    query: vi.fn(async () => ({
      rows: manifest ? [{ manifest_json: manifest }] : [],
    })),
  } as never;
}

/** Vault stub that allows exactly the aliases it is given. */
function vaultAllowing(allowed: readonly string[], value = 'resolved-value') {
  return {
    resolveSecretForZone: vi.fn(async (alias: string) => {
      if (!allowed.includes(alias)) throw new Error(`Access denied for ${alias}`);
      return value;
    }),
  } as never;
}

describe('P0-4 zone secret injection', () => {
  it('returns nothing when the zone declares no aliases', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ zone_id: 'zone.a' }),
      vaultAllowing(['VAULT:SHOP_TOKEN']),
      'zone.a',
    );
    expect(result.secrets).toEqual({});
    expect(result.skipped).toEqual([]);
  });

  it('injects an alias the manifest declares and the vault allows', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ allowed_secret_aliases: ['SHOP_TOKEN'] }),
      vaultAllowing(['VAULT:SHOP_TOKEN'], 's3cret'),
      'zone.a',
    );
    // The env name drops the VAULT: prefix so the tool reads SHOP_TOKEN.
    expect(result.secrets).toEqual({ SHOP_TOKEN: 's3cret' });
    expect(result.skipped).toEqual([]);
  });

  it('skips an alias the vault refuses, and says why', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ allowed_secret_aliases: ['SHOP_TOKEN', 'OTHER_TOKEN'] }),
      vaultAllowing(['VAULT:SHOP_TOKEN'], 's3cret'),
      'zone.a',
    );
    expect(Object.keys(result.secrets)).toEqual(['SHOP_TOKEN']);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.alias).toBe('VAULT:OTHER_TOKEN');
    expect(result.skipped[0]!.reason).toContain('Access denied');
  });

  it('never reads the vault for a zone with no manifest row', async () => {
    const vault = vaultAllowing(['VAULT:SHOP_TOKEN']);
    const result = await resolveZoneSecrets(poolWith(null), vault, 'zone.missing');
    expect(result.secrets).toEqual({});
    expect((vault as unknown as { resolveSecretForZone: { mock: { calls: unknown[] } } })
      .resolveSecretForZone.mock.calls).toHaveLength(0);
  });

  it('treats a non-array alias list as empty rather than throwing', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ allowed_secret_aliases: 'SHOP_TOKEN' }),
      vaultAllowing(['VAULT:SHOP_TOKEN']),
      'zone.a',
    );
    expect(result.secrets).toEqual({});
  });

  it('works without a vault, injecting nothing', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ allowed_secret_aliases: ['SHOP_TOKEN'] }),
      undefined,
      'zone.a',
    );
    expect(result.secrets).toEqual({});
  });

  it('accepts an alias already prefixed with VAULT:', async () => {
    const result = await resolveZoneSecrets(
      poolWith({ allowed_secret_aliases: ['VAULT:SHOP_TOKEN'] }),
      vaultAllowing(['VAULT:SHOP_TOKEN']),
      'zone.a',
    );
    expect(result.secrets).toEqual({ SHOP_TOKEN: 'resolved-value' });
  });

  it('normalises an alias into a usable environment variable name', () => {
    expect(envNameForAlias('VAULT:SHOP_TOKEN')).toBe('SHOP_TOKEN');
    expect(envNameForAlias('SHOP_TOKEN')).toBe('SHOP_TOKEN');
    expect(envNameForAlias('VAULT:A-B.C')).toBe('A_B_C');
    expect(envNameForAlias('VAULT:9LIVES')).toBe('9LIVES');
  });
});
