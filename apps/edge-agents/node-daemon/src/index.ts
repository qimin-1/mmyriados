/**
 * AI Town edge daemon entrypoint.
 *
 * Modes:
 *   node dist/index.js pair <pairingCode>   exchange a code for a credential
 *   node dist/index.js run                  connect and report
 *
 * The daemon is deliberately read-only toward the host: it samples telemetry and
 * forwards events. Remote command execution is gated behind the town's lease and
 * autonomy policy and is not implemented here.
 */
import { EdgeClient } from './client.js';
import { loadConfig } from './config.js';
import { readCredential, writeCredential } from './credential.js';
import type { EdgeHello, EdgeEventFrame, EdgeTelemetryFrame } from './protocol.js';
import { sampleTelemetry } from './telemetry.js';

const VERSION = '0.1.0';

async function pair(code: string): Promise<void> {
  const config = loadConfig();
  const deviceId = `${config.deviceLabel}-${Date.now().toString(36)}`;

  const res = await fetch(`${config.serverUrl}/api/edge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pairingCode: code,
      deviceId,
      deviceType: 'LINUX_DAEMON',
    }),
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
        capabilities: ['telemetry'],
        permissionChecklist: {},
      };
      client.send(hello);
    },
    onAck: (idempotencyId) => {
      console.log(`acked event ${idempotencyId}`);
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
      metrics: {
        cpuCount: t.cpuCount,
        loadAvg1: t.loadAvg1,
        memTotalBytes: t.memTotalBytes,
        memFreeBytes: t.memFreeBytes,
        uptimeSeconds: t.uptimeSeconds,
        platform: t.platform,
        release: t.release,
      },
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

/** Build an EDGE_EVENT frame; exported so callers can reuse the idempotency shape. */
export function buildEvent(params: {
  deviceId: string;
  category: EdgeEventFrame['category'];
  sender: string;
  text: string;
  idempotencyId: string;
}): EdgeEventFrame {
  return {
    type: 'EDGE_EVENT',
    deviceId: params.deviceId,
    idempotencyId: params.idempotencyId,
    category: params.category,
    sender: params.sender,
    text: params.text,
    occurredAt: new Date().toISOString(),
  };
}

const [, , command, arg] = process.argv;
if (command === 'pair' && arg) {
  void pair(arg);
} else if (command === 'run') {
  void run();
} else {
  console.log('usage: ai-town-node-daemon <pair <code> | run>');
}
