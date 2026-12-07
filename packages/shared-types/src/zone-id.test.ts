import { describe, expect, it } from 'vitest';
import { ZoneManifestSchema } from './schemas.js';

/**
 * The foundry builds zone ids from a user-supplied slug. Both supported shapes
 * must accept a real generated id, and a dotted form must stay rejected so the
 * regression cannot creep back.
 */
function manifestWith(zoneId: string) {
  return {
    zone_id: zoneId,
    display_name: 'Demo Zone',
    category: 'DEV_TOOL',
    adapter_type: 'LOCAL_CLI_PTY',
  };
}

describe('ZoneManifestSchema zone_id', () => {
  it('accepts the zone-ext- form used by the foundry', () => {
    const parsed = ZoneManifestSchema.safeParse(manifestWith('zone-ext-jq-drill'));
    expect(parsed.success).toBe(true);
  });

  it('accepts the underscored municipal form', () => {
    const parsed = ZoneManifestSchema.safeParse(manifestWith('zone.audit_ops'));
    expect(parsed.success).toBe(true);
  });

  it('rejects the dotted-plus-hyphen form that used to be generated', () => {
    const parsed = ZoneManifestSchema.safeParse(manifestWith('zone.ext.jq-drill'));
    expect(parsed.success).toBe(false);
  });
});
