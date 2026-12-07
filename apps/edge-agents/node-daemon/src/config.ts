/**
 * Daemon configuration, read from the environment with sane defaults.
 *
 * The credential file is the only place a secret lives; it is written 0600 and
 * never logged.
 */
import os from 'node:os';
import path from 'node:path';

export interface DaemonConfig {
  /** Town server base URL, e.g. https://town.example.com */
  serverUrl: string;
  /** Where the paired credential is cached (0600). */
  credentialPath: string;
  /** Device label reported in EDGE_HELLO. */
  deviceLabel: string;
  telemetryIntervalMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
}

function defaultCredentialPath(): string {
  const home = os.homedir();
  return path.join(home, '.ai-town', 'edge-credential.json');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const serverUrl = env.TOWN_SERVER_URL?.trim();
  if (!serverUrl) {
    throw new Error('TOWN_SERVER_URL is required (e.g. https://town.example.com)');
  }
  const parsed = new URL(serverUrl);
  // Only http(s); a device credential must never be sent over another scheme.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`unsupported TOWN_SERVER_URL scheme: ${parsed.protocol}`);
  }

  return {
    serverUrl: serverUrl.replace(/\/+$/, ''),
    credentialPath: env.TOWN_EDGE_CREDENTIAL_PATH?.trim() || defaultCredentialPath(),
    deviceLabel: env.TOWN_EDGE_LABEL?.trim() || os.hostname(),
    telemetryIntervalMs: Number(env.TOWN_EDGE_TELEMETRY_MS ?? 30_000),
    reconnectBaseMs: Number(env.TOWN_EDGE_RECONNECT_BASE_MS ?? 1_000),
    reconnectMaxMs: Number(env.TOWN_EDGE_RECONNECT_MAX_MS ?? 60_000),
  };
}
