import type { WsChannel } from '@ai-town/shared-types';
import type { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { handleEdgeV72ControlFrame, sendEdgeNack, sendEdgeRevoked, sendEdgeWelcome } from './edge-protocol-v72.js';
import { handleTownClientMessage } from './town-hub-projection.js';
import { routePathToWorkEvent } from './work-stream-emitter.js';

function fakeSocket() {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    readyState: 1,
    send: vi.fn((raw: string) => {
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    }),
  } as unknown as WebSocket & { sent: Array<Record<string, unknown>> };
}

describe('V7.2 WebSocket & Edge protocol handlers', () => {
  it('handles /ws/town PING -> PONG, HELLO -> HELLO_ACK, and RESYNC -> WORLD_SNAPSHOT fallback', async () => {
    const sock = fakeSocket();
    const makeEnv = (channel: WsChannel, type: string, payload: Record<string, unknown>) => ({
      channel,
      type,
      ts: '2026-12-15T00:00:00Z',
      seq: 1,
      payload,
    });
    const buildSnap = async () => ({ zones: [{ zone_id: 'zone.citadel' }], agents: [] });

    await handleTownClientMessage(undefined, sock, makeEnv, buildSnap, JSON.stringify({ type: 'PING' }));
    await handleTownClientMessage(undefined, sock, makeEnv, buildSnap, JSON.stringify({ type: 'HELLO', client: 'web3d' }));
    await handleTownClientMessage(undefined, sock, makeEnv, buildSnap, JSON.stringify({ type: 'RESYNC', sinceSeq: 0 }));

    expect(sock.sent[0]!['type']).toBe('PONG');
    expect(sock.sent[1]!['type']).toBe('HELLO_ACK');
    expect((sock.sent[1]!['payload'] as Record<string, unknown>)['channels']).toContain('town.work.stream');
    expect(sock.sent[2]!['type']).toBe('WORLD_SNAPSHOT');
  });

  it('maps HTTP mutation paths to §17.1 town.work.stream event names', () => {
    expect(routePathToWorkEvent('/api/v1/business-intents/123/reconcile')).toBe('INTENT_CHANGED');
    expect(routePathToWorkEvent('/api/v1/deliveries/123/retry')).toBe('DELIVERY_CHANGED');
    expect(routePathToWorkEvent('/api/v1/zones/zone.a/releases/1/activate')).toBe('READINESS_CHANGED');
    expect(routePathToWorkEvent('/api/v1/backups/export')).toBe('BACKUP_PROGRESS');
  });

  it('emits EDGE_WELCOME, EDGE_NACK, EDGE_REVOKED and handles EDGE_JOB_PROGRESS & ASSIST_*', async () => {
    const sock = fakeSocket();
    sendEdgeWelcome(sock, 'dev-1', ['telemetry']);
    sendEdgeNack(sock, 'INVALID_FRAME', false, 'ev-1');
    sendEdgeRevoked(sock, 'dev-1', 'owner_revoked');

    expect(sock.sent.map((f) => f['type'])).toEqual(['EDGE_WELCOME', 'EDGE_NACK', 'EDGE_REVOKED']);

    const publishWork = vi.fn();
    const publishAlert = vi.fn();
    const publishScreen = vi.fn();
    const hub = { publishWork, publishAlert, publishScreen };
    const noopPool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as never;

    expect(await handleEdgeV72ControlFrame(noopPool, hub, 'dev-1', { type: 'EDGE_JOB_PROGRESS', progress: 50, stage: 'sync' })).toBe(true);
    expect(publishWork).toHaveBeenCalledWith('JOB_PROGRESS', expect.objectContaining({ progress: 50 }));

    expect(await handleEdgeV72ControlFrame(noopPool, hub, 'dev-1', { type: 'ASSIST_REQUEST', reason: '2FA needed' })).toBe(true);
    expect(publishAlert).toHaveBeenCalledWith('HUMAN_SCREEN_ASSIST', expect.objectContaining({ reason: '2FA needed' }));

    expect(await handleEdgeV72ControlFrame(noopPool, hub, 'dev-1', { type: 'ASSIST_RESULT', outcome: 'DONE', approved: true })).toBe(true);
    expect(publishScreen).toHaveBeenCalledWith('CONTROL_CHANGED', expect.objectContaining({ outcome: 'DONE' }));
  });
});
