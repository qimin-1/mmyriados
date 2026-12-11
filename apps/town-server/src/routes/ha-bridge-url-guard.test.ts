/**
 * The Home Assistant bridge may not be pointed at this server.
 *
 * `POST /api/perception/home-assistant/service-call` builds its target from the
 * saved `config.url`, so saving `http://127.0.0.1:5432` would turn the route into
 * a way to poke the server's own loopback services. Only the owner can save that
 * value, so it is a configuration surface rather than an anonymous one — but the
 * standing rule for this codebase is that no outbound request leaves without its
 * host being checked, and the check costs nothing.
 *
 * The line is drawn at what a LAN appliance can never legitimately be. Home
 * Assistant lives on the local network, so `192.168.x.x` stays allowed; loopback,
 * link-local, `0.0.0.0` and multicast are refused because those point back at this
 * server or at nothing.
 */
import { describe, expect, it } from 'vitest';

import { bridgeUrlProblem } from './home-assistant.routes.js';

describe('the bridge URL guard', () => {
  it('refuses loopback in every form', () => {
    for (const url of [
      'http://127.0.0.1:8123',
      'http://127.1.2.3:8123',
      'http://localhost:8123',
      'http://[::1]:8123',
      'ws://127.0.0.1:8123/api/websocket',
    ]) {
      expect(bridgeUrlProblem(url), url).toContain('loopback');
    }
  });

  it('refuses addresses that point at nothing', () => {
    expect(bridgeUrlProblem('http://0.0.0.0:8123')).toContain('unspecified');
    expect(bridgeUrlProblem('http://169.254.1.1:8123')).toContain('link-local');
    expect(bridgeUrlProblem('http://224.0.0.1:8123')).toContain('multicast');
    expect(bridgeUrlProblem('http://[fe80::1]:8123')).toContain('link-local');
  });

  it('refuses a scheme it cannot reason about', () => {
    expect(bridgeUrlProblem('file:///etc/passwd')).toContain('http(s) or ws(s)');
    expect(bridgeUrlProblem('gopher://example.com')).toContain('http(s) or ws(s)');
  });

  it('refuses something that is not a URL at all', () => {
    expect(bridgeUrlProblem('not a url')).toContain('not a valid URL');
  });

  it('allows a LAN appliance, which is what Home Assistant is', () => {
    // Blocking private ranges would break the feature: HA runs on the local net.
    expect(bridgeUrlProblem('http://192.168.0.50:8123')).toBeNull();
    expect(bridgeUrlProblem('ws://192.168.1.10:8123/api/websocket')).toBeNull();
    expect(bridgeUrlProblem('http://10.1.2.3:8123')).toBeNull();
    expect(bridgeUrlProblem('https://172.16.5.4:8123')).toBeNull();
  });

  it('allows a public hostname', () => {
    expect(bridgeUrlProblem('https://ha.example.com')).toBeNull();
    expect(bridgeUrlProblem('http://homeassistant.local:8123')).toBeNull();
  });
});
