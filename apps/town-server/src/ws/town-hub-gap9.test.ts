/**
 * Gap 9 — two thirds of the CyberPulse stream was silently dropped.
 *
 * `flushCyberPulse` spliced the whole queue and then chose ONE of
 * `MATRIX_STREAM_BATCH` / `CIRCUIT_TRAFFIC` / `THINKING_PULSE_BATCH` by comparing their
 * lengths. The other two arrays were already out of the queue, so they were gone.
 *
 * The test drives the hub directly with a fake socket: no server, no credential, and the
 * assertions are about which envelopes actually reached the wire.
 */
import { describe, expect, it } from 'vitest';

import { TownWebSocketHub } from './town-hub.js';

/** A socket that records what was sent, in a shape `broadcastEnvelope` accepts. */
function fakeSocket() {
  const sent: string[] = [];
  return {
    sent,
    socket: {
      readyState: 1,
      send: (payload: string) => sent.push(payload),
      close: () => undefined,
    },
  };
}

function makeHub() {
  // Only `pool` and `scrubber` are reached by pushCyberPulse / flushCyberPulse.
  const ctx = {
    pool: { query: async () => ({ rows: [], rowCount: 0 }) },
    scrubber: { scrub: (value: string) => value },
  };
  return new TownWebSocketHub(ctx as never);
}

/** The parsed envelopes one client received. */
function envelopes(sent: string[]): Array<{ type: string; payload: Record<string, unknown> }> {
  return sent.map((raw) => {
    const parsed = JSON.parse(raw) as { type: string; payload: Record<string, unknown> };
    return { type: parsed.type, payload: parsed.payload };
  });
}

describe('flushing the pulse queue', () => {
  it('sends every non-empty kind, not just the longest', () => {
    const hub = makeHub();
    const { sent, socket } = fakeSocket();
    const clients = (hub as unknown as { townClients: Set<Record<string, unknown>> }).townClients;
    clients.add({ socket, clientKind: 'web3d', pulseMs: 150, timer: null });

    // One of each kind. The old code compared lengths (all 1) and sent only matrix.
    hub.pushCyberPulse({ kind: 'THINKING', data: { agentId: 'a', stageText: 'thinking' } });
    hub.pushCyberPulse({ kind: 'TRAFFIC', data: { roadKey: 'r1', intensity: 1 } });
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'm1' } });

    const first = hub.flushCyberPulse('web3d');
    expect(first).not.toBeNull();

    const types = envelopes(sent).map((e) => e.type);
    expect(types).toContain('THINKING_PULSE_BATCH');
    expect(types).toContain('CIRCUIT_TRAFFIC');
    expect(types).toContain('MATRIX_STREAM_BATCH');
    expect(types).toHaveLength(3);
  });

  it('puts each kind in its own payload key', () => {
    const hub = makeHub();
    const { sent, socket } = fakeSocket();
    (hub as unknown as { townClients: Set<Record<string, unknown>> }).townClients.add({
      socket,
      clientKind: 'web3d',
      pulseMs: 150,
      timer: null,
    });

    hub.pushCyberPulse({ kind: 'THINKING', data: { stageText: 't' } });
    hub.pushCyberPulse({ kind: 'TRAFFIC', data: { roadKey: 'r' } });
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'l' } });
    hub.flushCyberPulse('web3d');

    const byType = new Map(envelopes(sent).map((e) => [e.type, e.payload]));
    expect(byType.get('THINKING_PULSE_BATCH')?.['items']).toHaveLength(1);
    expect(byType.get('CIRCUIT_TRAFFIC')?.['roads']).toHaveLength(1);
    expect(byType.get('MATRIX_STREAM_BATCH')?.['lines']).toHaveLength(1);
  });

  it('sends nothing for an empty queue', () => {
    const hub = makeHub();
    expect(hub.flushCyberPulse('web3d')).toBeNull();
  });

  it('sends only the kinds that are present', () => {
    const hub = makeHub();
    const { sent, socket } = fakeSocket();
    (hub as unknown as { townClients: Set<Record<string, unknown>> }).townClients.add({
      socket,
      clientKind: 'mobile_pixel',
      pulseMs: 500,
      timer: null,
    });

    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'only matrix' } });
    hub.flushCyberPulse('mobile_pixel');

    const types = envelopes(sent).map((e) => e.type);
    expect(types).toEqual(['MATRIX_STREAM_BATCH']);
  });

  it('drains the queue so a second flush is empty', () => {
    const hub = makeHub();
    const { socket } = fakeSocket();
    (hub as unknown as { townClients: Set<Record<string, unknown>> }).townClients.add({
      socket,
      clientKind: 'web3d',
      pulseMs: 150,
      timer: null,
    });
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'x' } });
    hub.flushCyberPulse('web3d');
    expect(hub.flushCyberPulse('web3d')).toBeNull();
  });

  it('does not deliver a web3d pulse to a mobile client', () => {
    const hub = makeHub();
    const web = fakeSocket();
    const mobile = fakeSocket();
    const clients = (hub as unknown as { townClients: Set<Record<string, unknown>> }).townClients;
    clients.add({ socket: web.socket, clientKind: 'web3d', pulseMs: 150, timer: null });
    clients.add({ socket: mobile.socket, clientKind: 'mobile_pixel', pulseMs: 500, timer: null });

    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'x' } });
    hub.flushCyberPulse('web3d');

    expect(web.sent.length).toBeGreaterThan(0);
    expect(mobile.sent).toHaveLength(0);
  });
});
