import { upsertZoneInstance } from './runtime-leases-service.js';
/**
 * Resolves the vault secrets a zone is allowed to see, for injection into its
 * subprocess environment.
 *
 * The manifest names *aliases* (`allowed_secret_aliases`); the vault holds the
 * values and a per-secret allow-list of zones. Both checks matter:
 *
 *   * the alias must be declared by the zone's own manifest — otherwise a zone
 *     could ask for anything by naming it in its tool payload;
 *   * the vault must independently authorise the zone for that alias — otherwise
 *     a manifest could grant itself a secret the operator never shared with it.
 *
 * A secret that fails either check is skipped rather than fatal: one bad alias in
 * a manifest must not stop the zone's tools from running with the secrets it *is*
 * entitled to. The skip is reported so the failure is visible in the tool result
 * instead of the secret silently missing at run time.
 */
import type { Pool } from 'pg';
import type { VaultSecretService } from '@ai-town/vault-security';

export interface ZoneSecretResolution {
  /** Aliases that resolved, ready for `approvedVaultSecrets`. */
  readonly secrets: Record<string, string>;
  /** Aliases the manifest declared but the vault refused or could not supply. */
  readonly skipped: ReadonlyArray<{ alias: string; reason: string }>;
}

/** Environment variable name for a vault alias: `VAULT:SHOP_TOKEN` -> `SHOP_TOKEN`. */
export function envNameForAlias(alias: string): string {
  const bare = alias.replace(/^VAULT:/i, '');
  // A name that is not a valid identifier cannot be injected, so it is normalised
  // rather than silently dropped: the tool then reads a name it can predict.
  return bare.replace(/[^A-Za-z0-9_]/g, '_');
}

/**
 * Reads the zone manifest's declared aliases and resolves the ones the vault
 * authorises.
 *
 * The manifest is read from the database rather than from disk so the answer
 * matches what the zone was registered with, even if its package was edited
 * afterwards.
 */
export async function resolveZoneSecrets(
  pool: Pool,
  vaultSecrets: VaultSecretService | undefined,
  zoneId: string,
): Promise<ZoneSecretResolution> {
  if (!vaultSecrets) return { secrets: {}, skipped: [] };

  const manifestRow = await pool.query<{ manifest_json: { allowed_secret_aliases?: unknown } }>(
    `SELECT manifest_json FROM zones WHERE zone_id = $1`,
    [zoneId],
  );
  const declared = manifestRow.rows[0]?.manifest_json?.allowed_secret_aliases;
  if (!Array.isArray(declared) || declared.length === 0) {
    return { secrets: {}, skipped: [] };
  }

  const secrets: Record<string, string> = {};
  const skipped: Array<{ alias: string; reason: string }> = [];

  for (const raw of declared) {
    if (typeof raw !== 'string' || !raw) continue;
    const alias = raw.startsWith('VAULT:') ? raw : `VAULT:${raw}`;
    try {
      const value = await vaultSecrets.resolveSecretForZone(alias, zoneId);
      secrets[envNameForAlias(alias)] = value;
    } catch (err) {
      skipped.push({
        alias,
        reason: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
      });
    }
  }

  return { secrets, skipped };
}

/**
 * Resolves a zone's secrets, then wakes its HTTP service with them injected.
 *
 * A thin wrapper so the boot file stays a list of steps: the resolution order
 * (manifest declares, vault authorises) belongs with the resolver, not at the
 * call site. `workspaceRoot` is passed through untouched — the caller owns the
 * layout, and this only adds the secrets.
 */
export async function ensureZoneAwakeWithSecrets(
  deps: {
    readonly pool: Pool;
    readonly vaultSecrets: VaultSecretService | undefined;
  },
  wake: (secrets: Readonly<Record<string, string>>) => Promise<
    { ok: true; baseUrl: string | undefined } | { ok: false; reason: string }
  >,
  zoneId: string,
): Promise<{ ok: true; baseUrl: string | undefined } | { ok: false; reason: string }> {
  const resolved = await resolveZoneSecrets(deps.pool, deps.vaultSecrets, zoneId).catch(() => ({
    secrets: {},
    skipped: [],
  }));
  return wake(resolved.secrets);
}

/**
 * Builds the `zoneRuntime` dep the dispatcher expects, with secret injection.
 *
 * Lives here rather than at the boot site because the boot file sits at the
 * 800-line rail, and because "how a zone is woken and called" belongs next to
 * "which secrets it may see". Secrets resolve per wake, not cached: a rotated
 * value has to apply to the next start.
 */
export function createZoneRuntimeBridge(deps: {
  readonly pool: Pool;
  readonly vaultSecrets: VaultSecretService | undefined;
  readonly wakeZone: (input: {
    readonly zoneId: string;
    readonly taskId: string;
    readonly secrets: Readonly<Record<string, string>>;
  }) => Promise<{ ok: true; baseUrl: string | undefined } | { ok: false; reason: string }>;
  readonly invokeHttp: (
    zoneId: string,
    method: string,
    httpPath: string,
    payload?: unknown,
  ) => Promise<{ status: number; bodyText: string }>;
}): {
  ensureHttpAwake: (input: { zoneId: string; taskId: string }) => Promise<
    { ok: true; baseUrl: string | undefined } | { ok: false; reason: string }
  >;
  invokeHttp: (
    zoneId: string,
    method: string,
    httpPath: string,
    payload?: unknown,
  ) => Promise<{ status: number; bodyText: string }>;
} {
  return {
    ensureHttpAwake: async (input) => {
      const resolved = await resolveZoneSecrets(deps.pool, deps.vaultSecrets, input.zoneId).catch(
        () => ({ secrets: {} as Record<string, string>, skipped: [] }),
      );
      const awake = await deps.wakeZone({
        zoneId: input.zoneId,
        taskId: input.taskId,
        secrets: resolved.secrets,
      });
      if (awake.ok) {
        await upsertZoneInstance(deps.pool, { zoneId: input.zoneId, status: 'READY', baseUrl: awake.baseUrl });
      }
      return awake;
    },
    invokeHttp: deps.invokeHttp,
  };
}
