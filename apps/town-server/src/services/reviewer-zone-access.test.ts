import { describe, expect, it, vi } from 'vitest';
import { validateReviewerZoneAccess } from './reviewer-zone-access.js';

function poolWith(agent: Record<string, unknown> | null) {
  return {
    query: vi.fn(async () => ({ rows: agent ? [agent] : [] })),
  } as never;
}

describe('validateReviewerZoneAccess', () => {
  it('does not query when no reviewer is named', async () => {
    const pool = poolWith(null);
    expect(await validateReviewerZoneAccess(pool, 'zone.citadel', null)).toEqual({ ok: true });
    expect((pool as unknown as { query: ReturnType<typeof vi.fn> }).query).not.toHaveBeenCalled();
  });

  it('allows a global inspector', async () => {
    const result = await validateReviewerZoneAccess(
      poolWith({ role: 'MAYOR', home_zone_id: 'zone.citadel', archived_at: null }),
      'zone.ext-clock',
      'mayor',
    );
    expect(result).toEqual({ ok: true });
  });

  it('rejects an archived or unknown reviewer', async () => {
    const missing = await validateReviewerZoneAccess(
      poolWith(null),
      'zone.citadel',
      'ghost',
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.status).toBe(400);
      expect(missing.error).toBe('REVIEWER_NOT_FOUND');
    }

    const archived = await validateReviewerZoneAccess(
      poolWith({ role: 'MAYOR', home_zone_id: 'zone.citadel', archived_at: '2026-01-01' }),
      'zone.citadel',
      'mayor',
    );
    expect(archived.ok).toBe(false);
    if (!archived.ok) expect(archived.error).toBe('REVIEWER_ARCHIVED');
  });

  it('rejects CURATOR outside archive/library/depot', async () => {
    const denied = await validateReviewerZoneAccess(
      poolWith({ role: 'CURATOR', home_zone_id: 'zone.library', archived_at: null }),
      'zone.citadel',
      'curator',
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.status).toBe(403);
      expect(denied.error).toBe('REVIEWER_INSPECTION_DENIED');
    }

    const allowed = await validateReviewerZoneAccess(
      poolWith({ role: 'CURATOR', home_zone_id: 'zone.library', archived_at: null }),
      'zone.archives',
      'curator',
    );
    expect(allowed).toEqual({ ok: true });
  });

  it('rejects ZONE_MANAGER on an external zone and allows its home zone', async () => {
    const manager = { role: 'ZONE_MANAGER', home_zone_id: 'zone.citadel', archived_at: null };
    const denied = await validateReviewerZoneAccess(poolWith(manager), 'zone.ext-clock', 'manager');
    expect(denied.ok).toBe(false);
    const allowed = await validateReviewerZoneAccess(poolWith(manager), 'zone.citadel', 'manager');
    expect(allowed).toEqual({ ok: true });
  });

  it('rejects WORKER_NPC, which never holds INSPECTION', async () => {
    const denied = await validateReviewerZoneAccess(
      poolWith({ role: 'WORKER_NPC', home_zone_id: 'zone.citadel', archived_at: null }),
      'zone.citadel',
      'worker-1',
    );
    expect(denied.ok).toBe(false);
  });
});
