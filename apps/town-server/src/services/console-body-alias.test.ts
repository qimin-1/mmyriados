import { describe, expect, it } from 'vitest';
import { normalizeConsoleBody } from './console-body-alias.js';

describe('console body aliases (V7.2 console -> route schemas)', () => {
  it('maps the console task form onto the task schema', () => {
    const out = normalizeConsoleBody('POST', '/api/tasks', {
      title: 't',
      objective: 'o',
      zoneId: 'zone.citadel',
      capability: 'general',
      acceptance: ['a'],
      agentId: 'mayor',
      tokenLimit: 1000,
      campaignId: '11111111-1111-4111-8111-111111111111',
    }) as Record<string, unknown>;
    expect(out['targetZoneId']).toBe('zone.citadel');
    expect(out['assignedAgentId']).toBe('mayor');
    expect(out['virtualTokenLimit']).toBe(1000);
    expect(out['objectiveSpec']).toEqual({ objective: 'o', capability: 'general', acceptance: ['a'], title: 't' });
    expect(out['zoneId']).toBeUndefined();
    expect(out['agentId']).toBeUndefined();
    expect(out['tokenLimit']).toBeUndefined();
  });

  it('gives a console-created conversation a subject and participants', () => {
    const out = normalizeConsoleBody('POST', '/api/conversations', { agentId: 'mayor' }) as Record<string, unknown>;
    expect(out['subjectRef']).toBe('agent:mayor');
    expect(out['participants']).toEqual(['mayor']);
    expect(typeof out['title']).toBe('string');
    expect(out['agentId']).toBeUndefined();
  });

  it('fills the campaign goal and coerces empty optional dates away', () => {
    const out = normalizeConsoleBody('POST', '/api/campaigns', {
      title: 'c',
      rawGoal: 'g',
      ownerAgentId: 'mayor',
      reviewAt: '',
      budget: '50000',
      scope: 'everything',
    }) as Record<string, unknown>;
    expect(out['userRawGoal']).toBe('g');
    expect(out['dailyTokenBudget']).toBe(50000);
    expect(out['scope']).toEqual({ note: 'everything' });
    expect(out['reviewAt']).toBeUndefined();
  });

  it('fills the intake key from the goal text', () => {
    const out = normalizeConsoleBody('POST', '/api/intakes', {
      sourceRef: 'chat:demo',
      goal: 'watch the devices',
      acceptance: ['a'],
    }) as Record<string, unknown>;
    expect(out['rawRequest']).toBe('watch the devices');
    expect(out['sourceKind']).toBe('OWNER_CHAT');
    expect(out['sourceKey']).toBe('console:watch-the-devices');
    expect(out['normalizedRequest']).toEqual({ acceptance: ['a'] });
    expect(out['sourceRef']).toEqual({ ref: 'chat:demo' });
  });

  it('maps the schedule form onto trigger mode fields', () => {
    const out = normalizeConsoleBody('POST', '/api/schedules', {
      title: 's',
      timezone: 'Asia/Shanghai',
      mode: 'CRON',
      expression: '0 8 * * *',
      targetRef: 'mayor',
      zoneId: 'zone.citadel',
      misfire: 'SKIP',
      kind: 'USER_CUSTOM',
    }) as Record<string, unknown>;
    expect(out['targetAgentId']).toBe('mayor');
    expect(out['triggerMode']).toBe('CRON_REPEAT');
    expect(out['cronExpr']).toBe('0 8 * * *');
    expect(out['wakeReason']).toBe('s');
  });

  it('maps secret/endpoint/model console forms onto their schemas', () => {
    const sec = normalizeConsoleBody('POST', '/api/vault/secrets', {
      displayName: 'Main key',
      purpose: 'LLM_API_KEY',
      secret: 'sk-test',
    }) as Record<string, unknown>;
    expect(sec['plaintextValue']).toBe('sk-test');
    expect(sec['secretAlias']).toBe('main-key');

    const ep = normalizeConsoleBody('POST', '/api/endpoints', {
      name: 'relay',
      protocol: 'OPENAI_COMPAT',
      baseUrl: 'http://127.0.0.1:9/v1',
      secretRef: 'main-key',
    }) as Record<string, unknown>;
    expect(ep['endpoint_id']).toBe('relay');
    expect(ep['display_name']).toBe('relay');
    expect(ep['protocol_type']).toBe('OPENAI_COMPAT');
    expect(ep['base_url']).toBe('http://127.0.0.1:9/v1');
    expect(ep['api_key_vault_ref']).toBe('main-key');

    const mod = normalizeConsoleBody('POST', '/api/models', {
      endpointId: 'relay',
      name: 'gpt-x',
      kind: 'CHAT',
      priority: 2,
      tags: ['fast'],
    }) as Record<string, unknown>;
    expect(mod['model_id']).toBe('gpt-x');
    expect(mod['endpoint_id']).toBe('relay');
    expect(mod['model_name']).toBe('gpt-x');
    expect(mod['model_kind']).toBe('CHAT');
    expect(mod['priority_weight']).toBe(2);
    expect(mod['routing_tags']).toEqual(['fast']);
  });

  it('maps blackboard, spend-mandates and approvals decide', () => {
    const bb = normalizeConsoleBody('POST', '/api/campaigns/abc/blackboard', {
      entryKey: 'goal.scope',
      content: 'all devices',
      sourceRef: 'chat:1',
    }) as Record<string, unknown>;
    expect(bb['authorAgentId']).toBe('mayor');
    expect(bb['content']).toEqual({ text: 'all devices' });
    expect(bb['sourceRef']).toEqual({ ref: 'chat:1' });

    const mand = normalizeConsoleBody('POST', '/api/spend-mandates', {
      channelScope: 'all',
      purposes: ['WORK'],
      currency: 'CNY',
      perCall: 1,
      perDay: 10,
      mode: 'CRON',
      validTo: '2027-01-01T00:00:00Z',
      approvalId: 'appr-1',
    }) as Record<string, unknown>;
    expect(mand['mode']).toBe('STANDING');
    expect(mand['approvedRef']).toBe('appr-1');
    expect(mand['channelScope']).toEqual({ note: 'all' });

    const dec = normalizeConsoleBody('POST', '/api/approvals/xyz/decide', {
      verdict: 'APPROVE',
      note: 'ok',
    }) as Record<string, unknown>;
    expect(dec['decision']).toBe('APPROVED');
  });

  it('leaves non-console payloads untouched', () => {
    const original = { title: 't', targetZoneId: 'zone.citadel', assignedAgentId: 'mayor' };
    expect(normalizeConsoleBody('POST', '/api/tasks', original)).toBe(original);
    const other = { anything: 1 };
    expect(normalizeConsoleBody('GET', '/api/tasks', other)).toBe(other);
  });
});
