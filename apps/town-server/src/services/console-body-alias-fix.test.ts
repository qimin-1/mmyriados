import { describe, expect, it } from 'vitest';
import { normalizeConsoleBody } from './console-body-alias.js';

/**
 * Regression tests for the console -> route body aliases added after the exhaustive
 * real-usage pass: every case below previously reached the route schema with the wrong
 * field name (400 INVALID_INPUT) or was silently ignored.
 */
describe('console-body-alias V7.2 fix round', () => {
  it('maps quota topup amount to topupTokens', () => {
    const out = normalizeConsoleBody('POST', '/api/quota/topup', {
      scopeType: 'ZONE',
      scopeId: 'zone.citadel',
      amount: 1234,
      ledgerDate: '2026-12-16',
      reason: 'e2e',
    }) as Record<string, unknown>;
    expect(out['topupTokens']).toBe(1234);
    expect(out['amount']).toBe(1234);
  });

  it('maps decision snooze runAt to minutes within bounds', () => {
    const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const out = normalizeConsoleBody('POST', '/api/decision-items/abc/snooze', { runAt }) as Record<string, unknown>;
    expect(typeof out['minutes']).toBe('number');
    expect(out['minutes'] as number).toBeGreaterThanOrEqual(58);
    expect(out['minutes'] as number).toBeLessThanOrEqual(62);
  });

  it('maps intake clarify answers to questions', () => {
    const out = normalizeConsoleBody('POST', '/api/intakes/abc/clarify', {
      answers: ['截止时间？', '验收材料？'],
      reason: 'e2e',
    }) as Record<string, unknown>;
    expect(out['questions']).toEqual(['截止时间？', '验收材料？']);
  });

  it('maps incident console fields on create, edit and mute-until', () => {
    const due = '2026-12-26T10:00:00.000Z';
    const created = normalizeConsoleBody('POST', '/api/incidents', {
      fingerprint: 'fp-1',
      severity: 'ERROR',
      ownerAgentId: 'mayor',
      deadline: due,
      impact: '影响面',
    }) as Record<string, unknown>;
    expect(created['ownerRef']).toBe('mayor');
    expect(created['dueAt']).toBe(due);
    expect(created['impact']).toBe('影响面');

    const patched = normalizeConsoleBody('PATCH', '/api/incidents/id-1', {
      ownerAgentId: 'sentinel',
      deadline: due,
      impact: '追加影响',
    }) as Record<string, unknown>;
    expect(patched['ownerRef']).toBe('sentinel');
    expect(patched['dueAt']).toBe(due);
    expect(patched['ownerAgentId']).toBeUndefined();

    const muted = normalizeConsoleBody('POST', '/api/incidents/id-1/mute-until', {
      validTo: due,
      reason: 'e2e',
    }) as Record<string, unknown>;
    expect(muted['mutedUntil']).toBe(due);
    expect(muted['validTo']).toBeUndefined();
  });

  it('maps zone edit console fields to column names', () => {
    const out = normalizeConsoleBody('PATCH', '/api/zones/zone.citadel', {
      displayName: '新名称',
      maxActionSlots: 4,
    }) as Record<string, unknown>;
    expect(out['display_name']).toBe('新名称');
    expect(out['max_action_slots']).toBe(4);
    expect(out['displayName']).toBeUndefined();
    expect(out['maxActionSlots']).toBeUndefined();
  });

  it('maps endpoint/model clone new ids and change-password old password', () => {
    const ep = normalizeConsoleBody('POST', '/api/endpoints/ep1/clone', {
      newEndpointId: 'ep-clone',
      displayName: 'Clone',
    }) as Record<string, unknown>;
    expect(ep['endpointId']).toBe('ep-clone');

    const md = normalizeConsoleBody('POST', '/api/models/ep1:m1/clone', {
      targetEndpointId: 'ep2',
      newModelId: 'm2',
    }) as Record<string, unknown>;
    expect(md['modelId']).toBe('m2');

    const pw = normalizeConsoleBody('POST', '/api/auth/change-password', {
      oldPassword: 'a',
      newPassword: 'bbbbbb',
    }) as Record<string, unknown>;
    expect(pw['currentPassword']).toBe('a');
  });

  it('maps bootstrap step value, concierge trigger and release trial inputs', () => {
    const boot = normalizeConsoleBody('POST', '/api/bootstrap/save-step', {
      step: 'model',
      value: 'done',
    }) as Record<string, unknown>;
    expect(boot['data']).toEqual({ value: 'done' });

    const due = '2026-12-26T02:30:00.000Z';
    const concierge = normalizeConsoleBody('PATCH', '/api/concierge/c1', {
      title: '改名',
      kind: 'ERRAND',
      trigger: due,
    }) as Record<string, unknown>;
    expect(concierge['nextDueAt']).toBe(due);
    expect(concierge['category']).toBe('ERRAND');

    const trial = normalizeConsoleBody('POST', '/api/zones/zone.a/releases/r1/trial', {
      inputs: 'trial-ref-1',
      capability: 'cap.a',
    }) as Record<string, unknown>;
    expect(trial['trialRef']).toBe('trial-ref-1');
  });
});
