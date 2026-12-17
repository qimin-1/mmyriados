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
import {
  NodeDaemonExecutor,
  defaultCaptureScreen,
  defaultPointerClick,
  platformDeviceType,
} from './executor.js';
import { canShowTray, showBalloon, showPairingForm } from './tray.js';
import os from 'node:os';
import type { EdgeCmdResult, EdgeHello, EdgeTelemetryFrame } from './protocol.js';
import { sampleTelemetry } from './telemetry.js';

const VERSION = '0.2.0';

/**
 * Pairs using a code and an explicit server URL.
 *
 * Split from `pair` so the tray form and the CLI share one implementation: the
 * tray collects two strings and calls this, and neither path can drift from the
 * other.
 */
async function pairWith(serverUrl: string, code: string): Promise<boolean> {
  const parsed = new URL(serverUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    console.error(`refusing scheme ${parsed.protocol}: only http(s) may carry a credential`);
    return false;
  }
  const deviceId = `${os.hostname()}-${Date.now().toString(36)}`;
  const deviceType = platformDeviceType();

  const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/edge/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceId, deviceType }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    console.error(`pairing failed: HTTP ${res.status} ${await res.text()}`);
    return false;
  }

  const body = (await res.json()) as { clientSecret: string; deviceId: string };
  const credentialPath = loadConfig().credentialPath;
  await writeCredential(credentialPath, {
    deviceId: body.deviceId,
    deviceType,
    clientSecret: body.clientSecret,
    serverUrl,
    pairedAt: new Date().toISOString(),
  });
  console.log(`paired as ${body.deviceId}; credential stored at ${credentialPath}`);
  return true;
}

/**
 * The tray flow: show the form, pair with what it returned, report the outcome.
 *
 * A host that cannot show a tray says so and prints the CLI equivalent rather
 * than failing silently.
 */
async function trayPair(): Promise<void> {
  const config = loadConfig();
  const request = await showPairingForm(config.serverUrl);
  if (!request) {
    console.log('配对窗口已关闭，未提交');
    return;
  }
  const ok = await pairWith(request.serverUrl, request.pairingCode);
  showBalloon(
    ok ? '配对成功' : '配对失败',
    ok ? `设备已登记：${config.credentialPath}` : '请检查服务器地址与配对码后重试',
  );
  if (!ok) process.exitCode = 1;
}

/**
 * CLI pairing: the server URL comes from the environment, which is what a
 * scripted install already sets. The credential handling lives in `pairWith`,
 * so the tray form and this command cannot drift apart.
 */
async function pair(code: string): Promise<void> {
  const config = loadConfig();
  const ok = await pairWith(config.serverUrl, code);
  if (!ok) process.exitCode = 1;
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

  /*
   * The real capture backend. It was never passed, so `capture_screen_frame`
   * answered `{ headless: true, frame: null }` on every host, including ones
   * with a perfectly good screen — which is exactly the picture the perception
   * panel's relay window needed.
   */
  const executor = new NodeDaemonExecutor({
    captureScreen: defaultCaptureScreen,
    pointerClick: defaultPointerClick,
  });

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
    onAssistRequest: (assist) => {
      client.send({
        type: 'ASSIST_RESULT',
        ...(assist.handoffId ? { handoffId: assist.handoffId } : {}),
        ...(assist.taskId ? { taskId: assist.taskId } : {}),
        outcome: 'DELEGATED_TO_LOCAL_HOST',
      });
    },
    onCommand: (request) => {
      client.send({ type: 'EDGE_JOB_PROGRESS', requestId: request.requestId, progress: 10, stage: request.command });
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
        client.send({ type: 'EDGE_JOB_PROGRESS', requestId: request.requestId, progress: 100, stage: result.ok ? 'done' : 'failed' });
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
} else if (command === 'tray') {
  // The tray flow needs a server URL and a code; on a host without a desktop it
  // reports that plainly instead of opening nothing.
  if (!canShowTray()) {
    console.log('本机没有图形桌面，无法显示配对窗口；请用: ai-town-node-daemon pair <code>');
  } else {
    void trayPair();
  }
} else if (command === 'run') {
  void run();
} else {
  console.log(
    'usage: ai-town-node-daemon <pair <code> | tray | run>\n' +
      '  pair <code>  用 TOWN_SERVER_URL 与配对码配对\n' +
      '  tray        打开配对窗口（Windows）\n' +
      '  run          连接并上报',
  );
}
