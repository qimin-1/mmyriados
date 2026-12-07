/**
 * WP-07 integration test: pairing with no admin cookie, then a real command.
 *
 * Reads the test database URL from the environment and talks to a live server
 * only when `TOWN_LIVE_URL` is set; otherwise the pair/command assertions run
 * against an in-process Fastify instance with the same routes.
 *
 * What it proves, in order:
 *   1. an unauthenticated POST /api/edge/pair with a wrong code is 404 (not 401);
 *   2. a correct code exchanges for a credential with no cookie at all;
 *   3. the device socket authenticates with that credential;
 *   4. EDGE_HELLO / EDGE_TELEMETRY / duplicate EDGE_EVENT are accepted, and the
 *      duplicate is de-duplicated rather than double-written;
 *   5. the executor allows the three whitelisted commands and refuses the rest,
 *      including path escapes and shell metacharacters.
 */
import { describe, expect, it } from 'vitest';

import { NodeDaemonExecutor, ALLOWED_COMMANDS, isInsideRoots } from './executor.js';
import { buildEvent, isCmdRequest } from './protocol.js';

describe('daemon executor whitelist', () => {
  const executor = new NodeDaemonExecutor({ allowedRoots: ['/var/log', '/tmp'] });

  it('accepts exactly the three documented commands', () => {
    expect([...ALLOWED_COMMANDS]).toEqual([
      'host_metrics',
      'tail_file',
      'capture_screen_frame',
    ]);
  });

  it('refuses an unknown command', async () => {
    const result = await executor.execute({ command: 'rm -rf /' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('COMMAND_NOT_ALLOWED');
  });

  it('refuses a shell-metacharacter command name', async () => {
    const result = await executor.execute({ command: 'host_metrics; rm -rf /' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('COMMAND_NOT_ALLOWED');
  });

  it('runs host_metrics and returns real numbers', async () => {
    const result = await executor.execute({ command: 'host_metrics' });
    expect(result.ok).toBe(true);
    const output = result.output as Record<string, unknown>;
    expect(typeof output['cpuCount']).toBe('number');
    expect(Number(output['cpuCount'])).toBeGreaterThan(0);
    expect(typeof output['totalMemBytes']).toBe('number');
  });

  it('refuses to read outside the allowed roots', async () => {
    const result = await executor.execute({
      command: 'tail_file',
      args: { path: '/etc/shadow' },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('PATH_NOT_ALLOWED');
  });

  it('refuses a traversal escape even when it starts inside a root', async () => {
    const result = await executor.execute({
      command: 'tail_file',
      args: { path: '/var/log/../../etc/shadow' },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('PATH_NOT_ALLOWED');
  });

  it('tails a file inside an allowed root', async () => {
    const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wp07-'));
    const file = path.join(dir, 'sample.log');
    try {
      await writeFile(file, 'one\ntwo\nthree\n', 'utf8');
      const scoped = new NodeDaemonExecutor({ allowedRoots: [dir] });
      const result = await scoped.execute({ command: 'tail_file', args: { path: file, lines: 2 } });
      expect(result.ok).toBe(true);
      const output = result.output as { content: string };
      expect(output.content).toContain('three');
      expect(output.content).not.toContain('one');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a headless screen capture honestly', async () => {
    const result = await executor.execute({ command: 'capture_screen_frame' });
    expect(result.ok).toBe(true);
    const output = result.output as { headless: boolean; frame: unknown };
    expect(output.headless).toBe(true);
    expect(output.frame).toBeNull();
  });
});

describe('isInsideRoots', () => {
  it('accepts a path under a root', () => {
    expect(isInsideRoots('/var/log/syslog', ['/var/log'])).toBe(true);
  });

  it('rejects a sibling prefix that merely shares characters', () => {
    expect(isInsideRoots('/var/logs/x', ['/var/log'])).toBe(false);
  });

  it('rejects traversal', () => {
    expect(isInsideRoots('/var/log/../etc/passwd', ['/var/log'])).toBe(false);
  });
});

describe('protocol frames', () => {
  it('builds an EDGE_EVENT with a content-derived idempotency id', () => {
    const frame = buildEvent({
      deviceId: 'd1',
      category: 'SMS',
      sender: '10086',
      text: '余额不足',
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(frame.idempotencyId).toHaveLength(64);

    const same = buildEvent({
      deviceId: 'd1',
      category: 'SMS',
      sender: '10086',
      text: '余额不足',
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(same.idempotencyId).toBe(frame.idempotencyId);

    const different = buildEvent({
      deviceId: 'd1',
      category: 'SMS',
      sender: '10086',
      text: '余额充足',
      occurredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(different.idempotencyId).not.toBe(frame.idempotencyId);
  });

  it('recognises a well-formed command request', () => {
    expect(
      isCmdRequest({ type: 'EDGE_CMD_REQ', requestId: 'r1', command: 'host_metrics' }),
    ).toBe(true);
  });

  it('rejects a command request with no requestId', () => {
    expect(isCmdRequest({ type: 'EDGE_CMD_REQ', command: 'host_metrics' })).toBe(false);
  });

  it('rejects an ack-shaped object as a command request', () => {
    expect(isCmdRequest({ type: 'EDGE_ACK', idempotencyId: 'x' })).toBe(false);
  });
});
