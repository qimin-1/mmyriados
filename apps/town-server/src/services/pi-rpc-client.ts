/**
 * Typed bridge to pi's official RpcClient.
 *
 * pi is installed in the foundry runtime sandbox rather than the repo's
 * dependency tree (see install_pi.sh), so it is loaded by absolute path at
 * runtime. Only the members the orchestrator needs are declared here.
 */

export interface PiEvent {
  type?: string;
  text?: string;
  assistantMessageEvent?: { delta?: string };
}

export type PiPromptDisposition = 'started' | 'handled' | 'queued' | 'steered';

export interface PiRpcClientOptions {
  cliPath: string;
  cwd?: string;
  env?: Record<string, string>;
  provider?: string;
  model?: string;
  args?: string[];
}

export interface PiRpcClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: PiEvent) => void): () => void;
  prompt(message: string): Promise<PiPromptDisposition>;
  getStderr(): string;
}

interface PiModule {
  RpcClient: new (options: PiRpcClientOptions) => PiRpcClient;
}

let cached: PiModule | null = null;

/**
 * Load pi's RpcClient from an explicit CLI path.
 *
 * The import target is derived from configuration the operator already controls
 * (the foundry runtime directory); it is resolved to an absolute path and the
 * resulting module is cached for the process lifetime.
 */
export async function loadPiRpcClient(cliPath: string): Promise<PiModule> {
  if (cached) return cached;

  const { pathToFileURL } = await import('node:url');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const absoluteCli = path.resolve(cliPath);
  if (!fs.existsSync(absoluteCli)) {
    throw new Error(`pi CLI not found at ${absoluteCli}`);
  }

  // The package root is two levels up from dist/cli.js.
  const packageRoot = path.resolve(path.dirname(absoluteCli), '..');
  const entry = path.join(packageRoot, 'dist', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`pi package entry not found at ${entry}`);
  }

  const mod = (await import(pathToFileURL(entry).href)) as PiModule;
  if (typeof mod.RpcClient !== 'function') {
    throw new Error('pi package does not expose RpcClient');
  }
  cached = mod;
  return mod;
}
