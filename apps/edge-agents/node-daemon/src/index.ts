/**
 * Node daemon entry point: pair once, then stay connected and serve commands.
 *
 * The daemon reports flat telemetry, answers EDGE_CMD_REQ through a strict
 * whitelist, and never assembles a shell string. Screen frames are pushed on the
 * separate `town.screen.stream` channel by the server; here they are only
 * produced on request.
 */
import { loadConfig } from './config.js';
import { readCredential, writeCredential } from './credential.js';
import { EdgeClient } from './client.js';
import { NodeDaemonExecutor } from './executor.js';
import type { EdgeCmdResult, EdgeHello, EdgeTelemetryFrame } from './protocol.js';
import { sampleTelemetry } from './telemetry.js';

const VERSION = '0.2.0';

async function pair(code: string): Promise<void> {
  const config = loadConfig();
  const deviceId = `${config.deviceLabel}-${Date.now().toString(36)}`;

  const res = await fetch(`${config.serverUrl}/api/edge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceId, deviceType: 'LINUX_DAEMON' }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    console.error(`pairing failed: HTTP ${res.status} ${await res.text()}`);
    process.exitCode = 1;
    return;
  }

  const body = (await res.json()) as { clientSecret: string; deviceId: string };
  await writeCredential(config.credentialPath, {
    deviceId: body.deviceId,
    deviceType: 'LINUX_DAEMON',
    clientSecret: body.clientSecret,
    serverUrl: config.serverUrl,
    pairedAt: new Date().toISOString(),
  });
  console.log(`paired as ${body.deviceId}; credential stored at ${config.credentialPath}`);
}

async function run(): Promise<void> {
  const config = loadConfig();
  const cred = await readCredential(config.credentialPath);
  if (!cred) {
    console.error(
      `no credential at ${config.credentialPath}; run: ai-town-node-daemon pair <code>`,
    );
    process.exitCode = 1;
    return;
  }

  const executor = new NodeDaemonExecutor();

  const client = new EdgeClient({
    serverUrl: config.serverUrl,
    credential: `${cred.deviceId}:${cred.clientSecret}`,
    label: config.deviceLabel,
    reconnectBaseMs: config.reconnectBaseMs,
    reconnectMaxMs: config.reconnectMaxMs,
    onOpen: () => {
      console.log('connected to town server');
      const hello: EdgeHello = {
        type: 'EDGE_HELLO',
        deviceId: cred.deviceId,
        deviceType: cred.deviceType,
        version: VERSION,
        capabilities: ['telemetry', 'host_metrics', 'tail_file', 'capture_screen_frame'],
        permissionHealth: {},
      };
      client.send(hello);
    },
    onAck: (idempotencyId, duplicate) => {
      console.log(`acked ${idempotencyId}${duplicate ? ' (duplicate)' : ''}`);
    },
    onCommand: (request) => {
      // Every command runs through the whitelist; an unknown name is refused by
      // the executor rather than being forwarded anywhere.
      void executor.execute({ command: request.command, args: request.args }).then((result) => {
        const frame: EdgeCmdResult = {
          type: 'EDGE_CMD_RES',
          requestId: request.requestId,
          ok: result.ok,
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
        client.send(frame);
        console.log(
          `cmd ${request.command} -> ${result.ok ? 'ok' : 'refused/failed'}` +
            (result.error ? ' (' + result.error.slice(0, 80) + ')' : ''),
        );
      });
    },
    onClose: (code, reason) => {
      console.error(`disconnected (${code}) ${reason}`);
    },
  });

  client.connect();

  const timer = setInterval(() => {
    const t = sampleTelemetry();
    const frame: EdgeTelemetryFrame = {
      type: 'EDGE_TELEMETRY',
      deviceId: cred.deviceId,
      cpuPercent: t.cpuPercent,
      memoryUsedRatio: t.memoryUsedRatio,
      diskUsedRatio: t.diskUsedRatio,
      occurredAt: t.occurredAt,
    };
    client.send(frame);
  }, config.telemetryIntervalMs);

  const shutdown = (): void => {
    clearInterval(timer);
    client.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const [, , command, arg] = process.argv;
if (command === 'pair' && arg) {
  void pair(arg);
} else if (command === 'run') {
  void run();
} else {
  console.log('usage: ai-town-node-daemon <pair <code> | run>');
}
