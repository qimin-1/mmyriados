/**
 * An appliance the owner configures may live on the LAN; it may not be this server.
 *
 * Two settings take a URL an operator points at on purpose: the upstream model
 * endpoint in the vault form, and the Home Assistant bridge. Both are legitimately
 * allowed to be private — a self-hosted model, a Raspberry Pi on port 8123 — so
 * blocking private ranges there would be an outage, not hardening.
 *
 * What an appliance can never be is this machine. Loopback in every form,
 * `0.0.0.0`, link-local (APIPA and the cloud metadata address), multicast and the
 * documentation reservations are refused, because those turn "call the configured
 * endpoint" into "reach the server's own services". Without the check the vault
 * form let an operator point the town's model calls at its own loopback.
 */
import { describe, expect, it } from 'vitest';

import { checkConfiguredUrl, isLocalOnlyAddress } from './configured-url-guard.js';

/** The protocol set the Home Assistant bridge allows. */
const BRIDGE = ['ws:', 'wss:', 'http:', 'https:'];

describe('a configured URL', () => {
  it('refuses loopback in every form', () => {
    for (const url of [
      'http://127.0.0.1:8123',
      'http://127.9.9.9:8123',
      'http://localhost:8123',
      'http://app.localhost',
      'http://[::1]:8123',
      'ws://127.0.0.1:8123/api/websocket',
    ]) {
      const check = checkConfiguredUrl(url, BRIDGE);
      expect(check.ok, url).toBe(false);
    }
  });

  it('refuses addresses that point at nothing', () => {
    expect(isLocalOnlyAddress('0.0.0.0')).toBe(true);
    expect(isLocalOnlyAddress('169.254.169.254')).toBe(true); // cloud metadata
    expect(isLocalOnlyAddress('224.0.0.1')).toBe(true);
    expect(isLocalOnlyAddress('::')).toBe(true);
    expect(isLocalOnlyAddress('fe80::1')).toBe(true);
    expect(isLocalOnlyAddress('ff02::1')).toBe(true);
  });

  it('refuses credentials smuggled in the URL', () => {
    const check = checkConfiguredUrl('http://user:pass@192.168.0.5:8123');
    expect(check.ok).toBe(false);
    expect(check.reason).toContain('credentials');
  });

  it('refuses a protocol the caller did not allow', () => {
    expect(checkConfiguredUrl('file:///etc/passwd').ok).toBe(false);
    expect(checkConfiguredUrl('gopher://example.com').ok).toBe(false);
    // ws is only allowed where the caller says so.
    expect(checkConfiguredUrl('ws://192.168.0.5:8123').ok).toBe(false);
    expect(checkConfiguredUrl('ws://192.168.0.5:8123', BRIDGE).ok).toBe(true);
  });

  it('allows a LAN appliance, which is the normal case for both settings', () => {
    for (const url of [
      'http://192.168.0.50:8123',
      'http://10.1.2.3:8000/v1',
      'https://172.16.5.4:8443',
      'http://[fd00::5]:8000', // unique-local is a LAN range
    ]) {
      expect(checkConfiguredUrl(url, BRIDGE).ok, url).toBe(true);
    }
  });

  it('allows a public host and a bare hostname', () => {
    expect(checkConfiguredUrl('https://api.example.com/v1').ok).toBe(true);
    expect(checkConfiguredUrl('http://homeassistant.local:8123', BRIDGE).ok).toBe(true);
  });
});
