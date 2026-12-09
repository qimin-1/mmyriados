import { describe, expect, it } from 'vitest';

import { decideSecretPark, findMissingSecrets } from './zone-secret-requirement.js';

/**
 * A build that needs an owner secret must park, not fail.
 *
 * The failure mode this guards against is a zone whose adapter calls an API:
 * before this existed the authoring round ended with a tool error and the build
 * was reported as "the model could not write the adapter", which told the
 * operator nothing about the missing credential.
 */
describe('findMissingSecrets', () => {
  it('reports nothing when every declared alias is configured', () => {
    const report = findMissingSecrets({
      declaredAliases: ['stripe_key', 'smtp_pass'],
      configured: () => true,
    });
    expect(report.requiresSecrets).toBe(false);
    expect(report.missing).toEqual([]);
    expect(report.summary).toBe('no missing secrets');
  });

  it('lists exactly the aliases the vault lacks', () => {
    const report = findMissingSecrets({
      declaredAliases: ['stripe_key', 'smtp_pass', 'map_token'],
      configured: (alias) => alias === 'stripe_key',
    });
    expect(report.requiresSecrets).toBe(true);
    expect(report.missing).toEqual(['smtp_pass', 'map_token']);
    expect(report.summary).toContain('2 secret(s)');
    expect(report.summary).toContain('smtp_pass');
  });

  it('needs no secret when the manifest declares none', () => {
    const report = findMissingSecrets({ declaredAliases: [], configured: () => false });
    expect(report.requiresSecrets).toBe(false);
  });

  it('ignores empty alias entries', () => {
    const report = findMissingSecrets({
      declaredAliases: ['', 'real_one'],
      configured: () => true,
    });
    expect(report.requiresSecrets).toBe(false);
  });
});

describe('decideSecretPark', () => {
  const report = {
    requiresSecrets: true as const,
    missing: ['smtp_pass'],
    summary: 'zone needs 1 secret(s) that the vault does not have: smtp_pass',
  };

  it('does not park when nothing is missing', () => {
    const decision = decideSecretPark({
      zoneId: 'zone-ext-a',
      displayName: 'A',
      report: { requiresSecrets: false, missing: [], summary: 'no missing secrets' },
    });
    expect(decision.requiresApproval).toBe(false);
    expect(decision.request).toBeUndefined();
  });

  it('describes a vault intake request for the missing aliases', () => {
    const decision = decideSecretPark({
      zoneId: 'zone-ext-b',
      displayName: 'B',
      report,
    });
    expect(decision.requiresApproval).toBe(true);
    // PROD_CONFIG, not QUOTA_TOPUP: a credential is being placed, nothing is paid.
    expect(decision.request?.riskCategory).toBe('PROD_CONFIG');
    expect(decision.request?.frozenCallArgs['vaultIntakeAliases']).toEqual(['smtp_pass']);
    expect(decision.request?.frozenCallArgs['action']).toBe('ZONE_SECRET_REQUIRED');
    expect(decision.request?.agentId).toBe('foundry-architect');
  });

  it('honours an explicit requesting agent', () => {
    const decision = decideSecretPark({
      zoneId: 'zone-ext-c',
      displayName: 'C',
      report,
      agentId: 'mayor',
    });
    expect(decision.request?.agentId).toBe('mayor');
  });
});
