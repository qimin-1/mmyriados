import { describe, expect, it } from 'vitest';
import {
  buildEvent,
  isAssistRequest,
  isNack,
  isPolicyChanged,
  isRevoked,
  isWelcome,
} from './protocol.js';

describe('node-daemon V7.2 §17.2 protocol frames', () => {
  it('recognizes EDGE_WELCOME, EDGE_NACK, EDGE_POLICY_CHANGED, EDGE_REVOKED, and ASSIST_REQUEST', () => {
    expect(isWelcome({ type: 'EDGE_WELCOME', deviceId: 'dev-1' })).toBe(true);
    expect(isNack({ type: 'EDGE_NACK', reason: 'INVALID_FRAME', retryable: false })).toBe(true);
    expect(isPolicyChanged({ type: 'EDGE_POLICY_CHANGED', deviceId: 'dev-1', policies: {} })).toBe(true);
    expect(isRevoked({ type: 'EDGE_REVOKED', deviceId: 'dev-1', reason: 'revoked' })).toBe(true);
    expect(isAssistRequest({ type: 'ASSIST_REQUEST', reason: 'need login click' })).toBe(true);
  });

  it('includes v=1 and stable eventKey on buildEvent', () => {
    const ev = buildEvent({
      deviceId: 'dev-1',
      category: 'LOCAL_STATUS',
      sender: 'host',
      text: 'ok',
      occurredAt: '2026-12-15T00:00:00Z',
    });
    expect(ev.v).toBe(1);
    expect(ev.eventKey).toBe(ev.idempotencyId);
  });
});
