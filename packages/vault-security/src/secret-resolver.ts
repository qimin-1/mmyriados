import type { Pool } from 'pg';
import type { VaultCipher } from './vault-cipher.js';

export class VaultAccessDeniedError extends Error {
  readonly statusCode = 403;

  constructor(secretAlias: string, zoneId: string) {
    super(`Access denied: zone "${zoneId}" is not authorized to resolve secret "${secretAlias}"`);
    this.name = 'VaultAccessDeniedError';
  }
}

export class VaultSecretNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(secretAlias: string, reason = 'metadata not found') {
    super(`Secret "${secretAlias}" unavailable: ${reason}`);
    this.name = 'VaultSecretNotFoundError';
  }
}

export interface UpsertVaultSecretInput {
  readonly secretAlias: string;
  readonly displayName: string;
  readonly secretCategory: 'LLM_API_KEY' | 'SSH_KEY' | 'EXT_SERVICE' | 'IM_BOT' | string;
  readonly allowedZoneIds: readonly string[];
  readonly plaintextValue: string;
}

/**
 * Zone-aware secret resolver that enforces `vault_secret_metadata.allowed_zone_ids`
 * strictly before touching or decrypting `data/vault.enc`.
 */
export class VaultSecretService {
  constructor(
    private readonly pool: Pool,
    private readonly cipher: VaultCipher,
  ) {}

  /**
   * Register or rotate a secret in both `vault_secret_metadata` and the encrypted vault file.
   */
  async upsertSecret(input: UpsertVaultSecretInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO vault_secret_metadata
         (secret_alias, display_name, secret_category, allowed_zone_ids, rotated_at)
       VALUES ($1, $2, $3, $4::text[], NOW())
       ON CONFLICT (secret_alias) DO UPDATE
       SET display_name = EXCLUDED.display_name,
           secret_category = EXCLUDED.secret_category,
           allowed_zone_ids = EXCLUDED.allowed_zone_ids,
           rotated_at = NOW()`,
      [
        input.secretAlias,
        input.displayName,
        input.secretCategory,
        [...input.allowedZoneIds],
      ],
    );
    this.cipher.setSecret(input.secretAlias, input.plaintextValue);
  }

  /**
   * Update the authorized `allowed_zone_ids` whitelist for an existing secret alias.
   */
  async updateAllowedZones(secretAlias: string, allowedZoneIds: readonly string[]): Promise<void> {
    const res = await this.pool.query(
      `UPDATE vault_secret_metadata
       SET allowed_zone_ids = $2::text[]
       WHERE secret_alias = $1`,
      [secretAlias, [...allowedZoneIds]],
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new VaultSecretNotFoundError(secretAlias);
    }
  }

  /**
   * Verify `zoneId` is present in `vault_secret_metadata.allowed_zone_ids` before decrypting.
   * Throws `VaultAccessDeniedError` (statusCode 403) if not whitelisted.
   */
  async resolveSecretForZone(secretAlias: string, zoneId: string): Promise<string> {
    if (!zoneId || zoneId.trim().length === 0) {
      throw new VaultAccessDeniedError(secretAlias, zoneId);
    }

    const res = await this.pool.query<{ allowed_zone_ids: string[] | null }>(
      'SELECT allowed_zone_ids FROM vault_secret_metadata WHERE secret_alias = $1',
      [secretAlias],
    );

    const row = res.rows[0];
    if (!row) {
      throw new VaultSecretNotFoundError(secretAlias);
    }

    const allowedZones = row.allowed_zone_ids ?? [];
    if (!allowedZones.includes(zoneId)) {
      throw new VaultAccessDeniedError(secretAlias, zoneId);
    }

    const secret = this.cipher.getSecret(secretAlias);
    if (secret === undefined) {
      throw new VaultSecretNotFoundError(secretAlias, 'cipher entry missing');
    }
    return secret;
  }
}
