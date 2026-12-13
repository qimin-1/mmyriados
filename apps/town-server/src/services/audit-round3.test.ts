/**
 * Regression tests for the second full-project audit (10 regions).
 *
 * Each case pins a defect that was found by reading the code and confirmed against
 * the live system, so the same mistake cannot come back silently.
 */
import { describe, expect, it } from 'vitest';

import { checkModelEndpointUrl } from './configured-url-guard.js';
import { objectiveSpecIsEmpty } from './executor-settle.js';
import { isAllowedSocketOrigin } from '../ws/socket-origin.js';

describe('model endpoint URL guard', () => {
  it('accepts loopback and LAN, which self-hosted models use', () => {
    expect(checkModelEndpointUrl('http://127.0.0.1:11434/v1').ok).toBe(true);
    expect(checkModelEndpointUrl('http://192.168.0.100:8000/v1').ok).toBe(true);
    expect(checkModelEndpointUrl('https://api.example.com/v1').ok).toBe(true);
  });

  it('refuses non-http schemes and embedded credentials', () => {
    expect(checkModelEndpointUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkModelEndpointUrl('http://user:pass@api.example.com/v1').ok).toBe(false);
  });

  it('refuses the cloud metadata address', () => {
    expect(checkModelEndpointUrl('http://169.254.169.254/latest/meta-data').ok).toBe(false);
  });
});

describe('websocket origin rule', () => {
  it('allows loopback, LAN and a configured origin', () => {
    expect(isAllowedSocketOrigin('http://localhost:18703')).toBe(true);
    expect(isAllowedSocketOrigin('http://192.168.0.100:18703')).toBe(true);
    expect(isAllowedSocketOrigin('http://10.1.2.3')).toBe(true);
  });

  it('refuses a public origin', () => {
    expect(isAllowedSocketOrigin('https://evil.example.com')).toBe(false);
    expect(isAllowedSocketOrigin('not a url')).toBe(false);
  });
});

describe('empty objective detection', () => {
  const poolFor = (spec: unknown) =>
    ({ query: async () => ({ rows: [{ objective_spec: spec }] }) }) as never;

  it('treats {} and null as empty', async () => {
    expect(await objectiveSpecIsEmpty(poolFor({}), 't')).toBe(true);
    expect(await objectiveSpecIsEmpty(poolFor(null), 't')).toBe(true);
  });

  it('does not treat a real objective as empty', async () => {
    expect(await objectiveSpecIsEmpty(poolFor({ objective: 'read the log' }), 't')).toBe(false);
  });
});
