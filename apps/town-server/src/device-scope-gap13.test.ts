/**
 * Gap 13 — three routes the phone already called answered `403 DEVICE_SCOPE`.
 *
 * A paired device holds `deviceId:clientSecret`: an edge credential, not a town session.
 * The whitelist is what stops a lost phone from rewriting configuration, so it has to be
 * exact — but "exact" had left out three routes the Android client calls, and each one
 * failed on the device while working in a browser:
 *
 *   * `GET /api/telemetry/overview`   — `TelemetryApi.kt`
 *   * `GET /api/screen/:zoneId/latest` — `HandoffApi.kt`
 *   * `POST /api/tasks/:id/screen-handoff-done` — `HandoffApi.kt`
 *
 * The point of this file is the closed half as much as the open half: widening the list
 * to a `'/api/screen'` prefix would also have opened `POST /api/screen/:zoneId/frame`,
 * which is an edge upload and has no business coming from a phone credential.
 */
import { describe, expect, it } from 'vitest';

import { deviceMayReach } from './auth-hook.js';

describe('what a paired device may reach', () => {
  it('reaches the three routes the Android client actually calls', () => {
    expect(deviceMayReach('/api/telemetry/overview', 'GET')).toBe(true);
    expect(deviceMayReach('/api/screen/zone.a/latest', 'GET')).toBe(true);
    expect(deviceMayReach('/api/tasks/abc-123/screen-handoff-done', 'POST')).toBe(true);
  });

  it('keeps every route it already had', () => {
    for (const [path, method] of [
      ['/api/approvals', 'GET'],
      ['/api/approvals', 'POST'],
      ['/api/ws-ticket', 'POST'],
      ['/api/world', 'GET'],
      ['/api/edge/device', 'GET'],
      ['/api/agents/worker-1/messages', 'POST'],
      ['/api/agents/worker-1/messages', 'GET'],
    ] as const) {
      expect(deviceMayReach(path, method), `${method} ${path}`).toBe(true);
    }
  });

  it('lets the phone tap the relayed screen', () => {
    // Gap 11's route: watching a frame and finishing the handoff but not touching it
    // would leave the relay a spectator sport.
    expect(deviceMayReach('/api/screen/zone.a/tap', 'POST')).toBe(true);
    expect(deviceMayReach('/api/screen/zone.a/tap', 'GET')).toBe(false);
    expect(deviceMayReach('/api/screen/a/b/tap', 'POST')).toBe(false);
  });

  it('does not open the edge frame upload with a broad screen prefix', () => {
    // `/api/screen/:zoneId/frame` is where an edge agent pushes a picture. A phone
    // credential is not an edge agent, and a prefix rule would have made it one.
    expect(deviceMayReach('/api/screen/zone.a/frame', 'POST')).toBe(false);
  });

  it('pins the method on every dynamic path', () => {
    expect(deviceMayReach('/api/screen/zone.a/latest', 'POST')).toBe(false);
    expect(deviceMayReach('/api/screen/zone.a/latest', 'DELETE')).toBe(false);
    expect(deviceMayReach('/api/tasks/abc/screen-handoff-done', 'GET')).toBe(false);
    expect(deviceMayReach('/api/agents/worker-1/messages', 'DELETE')).toBe(false);
  });

  it('refuses a deeper path that merely starts with an allowed one', () => {
    // The pattern is anchored at both ends: one segment, then the fixed tail.
    expect(deviceMayReach('/api/screen/a/b/latest', 'GET')).toBe(false);
    expect(deviceMayReach('/api/tasks/a/b/screen-handoff-done', 'POST')).toBe(false);
    expect(deviceMayReach('/api/agents/a/b/messages', 'POST')).toBe(false);
  });

  it('refuses the management surface', () => {
    for (const path of [
      '/api/config',
      '/api/models',
      '/api/secrets',
      '/api/vault/export',
      '/api/im-channels',
      '/api/prompts/system',
      '/api/agents/worker-1/abort',
      '/api/skills/import',
      '/api/backup/run',
      '/api/admin/users',
    ]) {
      expect(deviceMayReach(path, 'GET'), path).toBe(false);
      expect(deviceMayReach(path, 'POST'), path).toBe(false);
    }
  });

  it('refuses a path traversal that normalises into an allowed prefix', () => {
    // The hook passes `request.url`'s pathname, which Fastify has already decoded; these
    // assertions pin that a literal attempt is not accepted either.
    expect(deviceMayReach('/api/approvals/../config', 'POST')).toBe(false);
    expect(deviceMayReach('/api/world/../../config', 'POST')).toBe(false);
  });

  it('refuses an empty or root path', () => {
    expect(deviceMayReach('', 'GET')).toBe(false);
    expect(deviceMayReach('/', 'GET')).toBe(false);
  });
});
