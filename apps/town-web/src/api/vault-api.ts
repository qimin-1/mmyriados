/**
 * Vault and quota API calls.
 *
 * Split out of `client.ts`, which reached the 800-line rail. Kept as an object spread
 * into `townApi` so every call site keeps reading `townApi.getVaultSecrets()`.
 */
import { requestJson } from './request';

export const vaultApi = {
  getVaultSecrets: async () => {
    const res = await requestJson<{
      secrets: Array<{ secretAlias: string; displayName: string; secretCategory: string; rotatedAt?: string }>;
    }>('/api/vault/secrets');
    return {
      secrets: res.secrets.map((s) => ({
        secret_alias: s.secretAlias,
        category: s.secretCategory,
        updated_at: String(s.rotatedAt ?? ''),
      })),
    };
  },
  /** Zeroes a scope's consumed tokens for the day (the console only offered top-up). */
  resetQuota: (body: { scopeType: string; scopeId: string }) =>
    requestJson<{ ok: boolean }>('/api/quota/reset', {
      method: 'POST',
      body: JSON.stringify({ scopeType: body.scopeType, scopeId: body.scopeId }),
    }),
  /** `allowed_zone_ids`: which zones may resolve it (server enforced all along). */
  upsertVaultSecret: (body: {
    secret_alias: string;
    category: string;
    plaintext_value: string;
    allowed_zone_ids?: readonly string[];
  }) =>
    requestJson<{ ok: boolean }>('/api/vault/secrets', {
      method: 'POST',
      body: JSON.stringify({
        secretAlias: body.secret_alias,
        displayName: body.secret_alias,
        secretCategory: body.category,
        allowedZoneIds:
          body.allowed_zone_ids && body.allowed_zone_ids.length > 0
            ? [...body.allowed_zone_ids]
            : ['zone.vault'],
        plaintextValue: body.plaintext_value,
      }),
    }),
  /** Removes a secret's metadata and its ciphertext. */
  deleteVaultSecret: (alias: string) =>
    requestJson<{ ok: boolean }>(`/api/vault/secrets/${encodeURIComponent(alias)}`, {
      method: 'DELETE',
    }),
  /** Rewrites which zones may resolve an existing secret. */
  updateVaultSecretZones: (alias: string, allowedZoneIds: readonly string[]) =>
    requestJson<{ ok: boolean }>(
      `/api/vault/secrets/${encodeURIComponent(alias)}/zones`,
      { method: 'PUT', body: JSON.stringify({ allowedZoneIds: [...allowedZoneIds] }) },
    ),
};
