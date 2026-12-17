/**
 * V7.2 D39 `credential_pools` weighted/least-loaded secret rotation.
 *
 * When multiple upstream credentials share one `alias_ref` in `credential_pools`,
 * `selectPooledSecret` distributes concurrent requests up to each entry's
 * `max_concurrency` before falling back cleanly to the plain vault alias.
 */
import type { Pool } from 'pg';
import type { SecretProviderPort } from './types.js';

export interface PooledCredentialSelection {
  readonly apiKey: string;
  readonly identityRef: string | null;
}

const activeByIdentity = new Map<string, number>();

export async function selectPooledSecret(
  pool: Pool,
  aliasRef: string,
  getSecret: SecretProviderPort,
): Promise<PooledCredentialSelection> {
  if (!pool || typeof pool.query !== 'function') {
    return { apiKey: await getSecret(aliasRef), identityRef: null };
  }

  let rows: Array<{ identity_ref: string; max_concurrency: number; quota: string | number }> = [];
  try {
    const res = await pool.query<{ identity_ref: string; max_concurrency: number; quota: string | number }>(
      `SELECT identity_ref, max_concurrency, quota
         FROM credential_pools
        WHERE alias_ref = $1 AND enabled = TRUE
        ORDER BY quota DESC, updated_at ASC`,
      [aliasRef],
    );
    rows = res.rows;
  } catch {
    return { apiKey: await getSecret(aliasRef), identityRef: null };
  }

  if (rows.length === 0) {
    return { apiKey: await getSecret(aliasRef), identityRef: null };
  }

  // Pick enabled identity with lowest load ratio below max_concurrency.
  const ranked = [...rows].sort((a, b) => {
    const loadA = (activeByIdentity.get(a.identity_ref) ?? 0) / Math.max(1, Number(a.max_concurrency || 1));
    const loadB = (activeByIdentity.get(b.identity_ref) ?? 0) / Math.max(1, Number(b.max_concurrency || 1));
    return loadA - loadB;
  });

  const chosen = ranked.find((r) => (activeByIdentity.get(r.identity_ref) ?? 0) < Math.max(1, Number(r.max_concurrency || 1))) ?? ranked[0]!;
  const inFlight = activeByIdentity.get(chosen.identity_ref) ?? 0;
  activeByIdentity.set(chosen.identity_ref, inFlight + 1);
  // Safety decay so unhandled errors never permanently pin concurrency.
  setTimeout(() => releasePooledIdentity(chosen.identity_ref), 60_000).unref?.();

  try {
    // Try pooled identityRef first, fall back to base aliasRef if vault only stores the alias.
    let apiKey: string;
    try {
      apiKey = await getSecret(chosen.identity_ref);
    } catch {
      apiKey = await getSecret(aliasRef);
    }
    return { apiKey, identityRef: chosen.identity_ref };
  } catch (err) {
    releasePooledIdentity(chosen.identity_ref);
    throw err;
  }
}

export function releasePooledIdentity(identityRef: string | null | undefined): void {
  if (!identityRef) return;
  const cur = activeByIdentity.get(identityRef) ?? 0;
  if (cur <= 1) activeByIdentity.delete(identityRef);
  else activeByIdentity.set(identityRef, cur - 1);
}
