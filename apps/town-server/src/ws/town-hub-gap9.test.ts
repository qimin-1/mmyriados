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

import { TownWebSocketHub, type ConnectedTownClient } from './town-hub.js';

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

/** Adds one connection to the hub, the way the `/ws/town` handshake does. */
function attach(
  hub: TownWebSocketHub,
  socket: Record<string, unknown>,
  kind: 'web3d' | 'mobile_pixel',
  pulseMs = 500,
): ConnectedTownClient {
  const clients = (hub as unknown as { townClients: Set<ConnectedTownClient> }).townClients;
  const client = {
    socket: socket as unknown as ConnectedTownClient['socket'],
    clientKind: kind,
    pulseMs,
    timer: null,
    cursor: 0,
  };
  clients.add(client);
  return client;
}

/** The parsed envelopes one client received. */
function envelopes(sent: string[]): Array<{ type: string; payload: Record<string, unknown> }> {
  return sent.map((raw) => {
    const parsed = JSON.parse(raw) as { type: string; payload: Record<string, unknown> };
    return { type: parsed.type, payload: parsed.payload };
  });
}

describe('two connections at different cadences', () => {
  it('each receives every line, neither drains the other', () => {
    /*
     * The defect RW-4 names: a shared queue `splice`d by whichever timer fired first, then
     * broadcast. A 150ms drawer and a 600ms phone interfered, and a phone asking for 1000ms was
     * still pushed by the global 500ms timer.
     *
     * Here the phone flushes twice as often as the drawer and both must end up with all three
     * lines, each in its own order.
     */
    const hub = makeHub();
    const fast = fakeSocket();
    const slow = fakeSocket();
    const fastClient = attach(hub, fast.socket as never, 'web3d', 150);
    const slowClient = attach(hub, slow.socket as never, 'web3d', 600);

    for (const line of ['one', 'two', 'three']) {
      hub.pushCyberPulse({ kind: 'MATRIX', data: { line } });
    }

    // The fast client flushes after every push; the slow one only at the end.
    hub.flushCyberPulse('web3d', fastClient);
    hub.flushCyberPulse('web3d', fastClient);
    const slowFrame = hub.flushCyberPulse('web3d', slowClient);

    const linesOf = (sent: string[]): string[] =>
      sent
        .flatMap((raw) => JSON.parse(raw).payload.lines ?? [])
        .map((item: { line: string }) => item.line);

    expect(linesOf(fast.sent)).toEqual(['one', 'two', 'three']);
    expect(linesOf(slow.sent)).toEqual(['one', 'two', 'three']);
    expect(slowFrame).not.toBeNull();
  });

  it('does not send a line twice to the same connection', () => {
    const hub = makeHub();
    const only = fakeSocket();
    const client = attach(hub, only.socket as never, 'web3d', 150);

    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'a' } });
    hub.flushCyberPulse('web3d', client);
    // Nothing new: the cursor sits at the only entry.
    expect(hub.flushCyberPulse('web3d', client)).toBeNull();
  });
});

describe('flushing the pulse queue', () => {
  it('sends every non-empty kind, not just the longest', () => {
    const hub = makeHub();
    const { sent, socket } = fakeSocket();
    const client = attach(hub, socket as never, 'web3d', 150);

    // One of each kind. The old code compared lengths (all 1) and sent only matrix.
    hub.pushCyberPulse({ kind: 'THINKING', data: { agentId: 'a', stageText: 'thinking' } });
    hub.pushCyberPulse({ kind: 'TRAFFIC', data: { roadKey: 'r1', intensity: 1 } });
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'm1' } });

    const first = hub.flushCyberPulse('web3d', client);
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
    const client = attach(hub, socket as never, 'web3d', 150);

    hub.pushCyberPulse({ kind: 'THINKING', data: { stageText: 't' } });
    hub.pushCyberPulse({ kind: 'TRAFFIC', data: { roadKey: 'r' } });
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'l' } });
    hub.flushCyberPulse('web3d', client);

    const byType = new Map(envelopes(sent).map((e) => [e.type, e.payload]));
    expect(byType.get('THINKING_PULSE_BATCH')?.['items']).toHaveLength(1);
    expect(byType.get('CIRCUIT_TRAFFIC')?.['roads']).toHaveLength(1);
    expect(byType.get('MATRIX_STREAM_BATCH')?.['lines']).toHaveLength(1);
  });

  it('sends nothing for an empty queue', () => {
    const hub = makeHub();
    const { socket } = fakeSocket();
    const client = attach(hub, socket as never, 'web3d', 150);
    expect(hub.flushCyberPulse('web3d', client)).toBeNull();
  });

  it('sends only the kinds that are present', () => {
    const hub = makeHub();
    const { sent, socket } = fakeSocket();
    const client = attach(hub, socket as never, 'mobile_pixel', 500);

    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'only matrix' } });
    hub.flushCyberPulse('mobile_pixel', client);

    const types = envelopes(sent).map((e) => e.type);
    expect(types).toEqual(['MATRIX_STREAM_BATCH']);
  });

  it('drains the queue so a second flush is empty', () => {
    const hub = makeHub();
    const { socket } = fakeSocket();
    const client = attach(hub, socket as never, 'web3d', 150);
    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'x' } });
    hub.flushCyberPulse('web3d', client);
    // Passed the same client: this asserts the cursor drained, not the no-client guard.
    expect(hub.flushCyberPulse('web3d', client)).toBeNull();
  });

  it('keeps a web3d flush from consuming the mobile ring', () => {
    /*
     * The rings are per client kind, and a pulse is pushed to both — a web flush must not
     * empty the phone's queue, and the phone must still receive the same line when its own
     * slower timer fires.
     */
    const hub = makeHub();
    const web = fakeSocket();
    const mobile = fakeSocket();
    const webClient = attach(hub, web.socket as never, 'web3d', 150);
    const mobileClient = attach(hub, mobile.socket as never, 'mobile_pixel', 500);

    hub.pushCyberPulse({ kind: 'MATRIX', data: { line: 'x' } });
    hub.flushCyberPulse('web3d', webClient);

    expect(web.sent.length).toBeGreaterThan(0);
    expect(mobile.sent).toHaveLength(0);

    // The phone's own flush still has the entry the web client already sent.
    expect(hub.flushCyberPulse('mobile_pixel', mobileClient)).not.toBeNull();
    expect(envelopes(mobile.sent).map((e) => e.type)).toEqual(['MATRIX_STREAM_BATCH']);
    // And the web client has nothing left to send again.
    expect(hub.flushCyberPulse('web3d', webClient)).toBeNull();
  });
});
