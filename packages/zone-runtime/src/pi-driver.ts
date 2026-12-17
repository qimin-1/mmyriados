import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CodingDriverPort,
  CodingDriverSessionConfig,
  CodingStreamEvent,
} from '@ai-town/shared-types';
import { buildCleanSubprocessEnv } from './clean-env.js';
import { spawnPi } from './pi-spawn.js';
import { killProcessTree } from './process-tree.js';

export interface PiModelsJsonConfig {
  readonly providers: {
    readonly 'town-proxy': {
      readonly baseUrl: string;
      readonly api: 'openai-completions';
      readonly apiKey: string;
      readonly models: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly contextWindow: number;
        readonly maxTokens: number;
      }>;
    };
  };
}

/** Name of the environment variable that carries the short-lived proxy token. */
export const PROXY_TOKEN_ENV = 'TOWN_PROXY_TOKEN';

export function buildPiModelsJson(
  proxyBaseUrl: string,
  modelName: string,
  limits: { readonly contextWindow?: number; readonly maxTokens?: number } = {},
): PiModelsJsonConfig {
  return {
    providers: {
      'town-proxy': {
        baseUrl: proxyBaseUrl,
        api: 'openai-completions',
        // pi's `$VAR` interpolation: this names the variable, the file holds no key.
        apiKey: '$' + PROXY_TOKEN_ENV,
        models: [
          {
            // pi validates the entry against `--model`; `contextWindow` and
            // `maxTokens` are required or it falls back to a catalogue that does
            // not know the town's model ids (addendum patch 5).
            id: modelName,
            name: modelName,
            contextWindow: limits.contextWindow ?? 128_000,
            maxTokens: limits.maxTokens ?? 8192,
          },
        ],
      },
    },
  };
}

/**
 * Parses a single JSONL line emitted by `pi --mode rpc` into a CodingStreamEvent.
 */
export function parsePiJsonlLine(rawLine: string): CodingStreamEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = typeof obj['type'] === 'string' ? obj['type'] : 'unknown';
    let text: string | undefined;
    if (typeof obj['text'] === 'string') {
      text = obj['text'];
    } else if (typeof obj['delta'] === 'string') {
      text = obj['delta'];
    } else if (
      obj['assistantMessageEvent'] &&
      typeof obj['assistantMessageEvent'] === 'object' &&
      typeof (obj['assistantMessageEvent'] as Record<string, unknown>)['delta'] === 'string'
    ) {
      text = (obj['assistantMessageEvent'] as Record<string, unknown>)['delta'] as string;
    } else if (typeof obj['message'] === 'string') {
      text = obj['message'];
    }
    return { type, text, data: obj };
  } catch {
    return { type: 'raw_log', text: trimmed, data: { raw: trimmed } };
  }
}

export interface PiRpcDriverOptions {
  readonly piBin?: string;
  readonly zoneRuntimeDir?: string;
  readonly dataBinDir?: string;
  readonly tz?: string;
  readonly proxyUrl?: string;
}

/**
 * CodingDriverPort implementation wrapping `@earendil-works/pi-coding-agent` (`pi --mode rpc`).
 * Isolates PI_CODING_AGENT_DIR + models.json per session and runs via buildCleanSubprocessEnv.
 */
export class PiRpcCodingDriver implements CodingDriverPort {
  readonly driverName = 'pi';

  private readonly piBin: string;
  private readonly zoneRuntimeDir?: string;
  private readonly dataBinDir?: string;
  private readonly tz?: string;
  private readonly proxyUrl?: string;

  private child: ChildProcess | null = null;
  private agentDir: string | null = null;
  private config: CodingDriverSessionConfig | null = null;
  private stdoutRemainder = '';
  private readonly listeners = new Set<(event: CodingStreamEvent) => void>();

  constructor(options: PiRpcDriverOptions = {}) {
    /*
     * The value is kept as configured. `spawnPi` resolves it to a JavaScript
     * entry, so a bare name never reaches npm's `.cmd` shim on Windows, and a
     * driver built with an absolute shim path (a test fixture) still works.
     */
    this.piBin = options.piBin ?? 'pi';
    this.zoneRuntimeDir = options.zoneRuntimeDir;
    this.dataBinDir = options.dataBinDir;
    this.tz = options.tz;
    this.proxyUrl = options.proxyUrl;
  }

  async startSession(config: CodingDriverSessionConfig): Promise<void> {
    if (this.child) {
      await this.abort();
    }

    this.config = config;
    const safeSession = config.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const agentDir = path.join(path.resolve(config.workdir), `.pi-agent-${safeSession}`);
    const sandboxHome = path.join(agentDir, 'home');
    await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(sandboxHome, { recursive: true, mode: 0o700 });

    const modelsPayload = buildPiModelsJson(config.proxyBaseUrl, config.modelName);
    await fs.writeFile(
      path.join(agentDir, 'models.json'),
      JSON.stringify(modelsPayload, null, 2),
      { mode: 0o600 },
    );

    const cleanEnv = buildCleanSubprocessEnv({
      taskHomeDir: sandboxHome,
      zoneRuntimeDir: this.zoneRuntimeDir,
      dataBinDir: this.dataBinDir,
      tz: this.tz ?? 'Asia/Shanghai',
      proxyUrl: this.proxyUrl,
      extraAllowlistedVars: {
        ...config.env,
        PI_CODING_AGENT_DIR: agentDir,
        TOWN_PROXY_TOKEN: config.proxyToken,
      },
    });

    const child = spawnPi({
      piBin: this.piBin,
      modelName: config.modelName,
      cwd: path.resolve(config.workdir),
      env: cleanEnv,
    });

    this.agentDir = agentDir;
    this.child = child;
    this.stdoutRemainder = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdoutChunk(chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.emit({ type: 'stderr', text });
      }
    });

    child.once('exit', (code, signal) => {
      this.emit({ type: 'process_exit', data: { code, signal } });
      if (this.child === child) {
        this.child = null;
      }
    });
  }

  async sendPrompt(prompt: string): Promise<{ ok: boolean; summary: string }> {
    const child = this.child;
    if (!child || !child.stdin || child.killed || child.exitCode !== null) {
      throw new Error('PiRpcCodingDriver session is not running');
    }

    const timeoutMs = this.config?.timeoutMs ?? 300_000;
    const chunks: string[] = [];

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean, summary: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve({ ok, summary });
      };

      const timer = setTimeout(() => {
        finish(false, chunks.join('') || 'Pi RPC prompt timed out');
      }, timeoutMs);

      const unsubscribe = this.onStreamEvent((ev) => {
        if (ev.text) chunks.push(ev.text);
        /*
         * T41 / F20 contract alignment with `foundry-author.ts`:
         *   * `agent_end` / `turn_end` are intermediate turn boundaries — never declare the
         *     session finished before `agent_settled` arrives.
         *   * `{ type: 'response', data: { disposition: 'handled' } }` means no run started;
         *     fail immediately instead of waiting for the full timeout.
         */
        if (ev.type === 'response' && ev.data?.['disposition'] === 'handled') {
          finish(false, 'agent reported handled without starting a run');
        } else if (ev.type === 'agent_settled') {
          finish(true, chunks.join('').trim() || 'Completed');
        } else if (ev.type === 'error') {
          finish(false, ev.text ?? JSON.stringify(ev.data ?? {}));
        } else if (ev.type === 'process_exit') {
          const code = ev.data?.['code'];
          finish(code === 0, chunks.join('').trim() || `Exited with code ${String(code)}`);
        }
      });

      const payload = JSON.stringify({ type: 'prompt', message: prompt }) + '\n';
      child.stdin!.write(payload, (err) => {
        if (err) {
          finish(false, err.message);
        }
      });
    });
  }

  onStreamEvent(listener: (event: CodingStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async abort(): Promise<void> {
    const child = this.child;
    if (!child) return;

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
      }
    } catch {
      // ignore write error during abort
    }

    /*
     * Take the tree, not just the parent: pi starts its own tools, and a
     * surviving grandchild keeps the working directory and any lock it holds.
     * `killProcessTree` signals the group on POSIX and runs `taskkill /T /F` on
     * Windows, so an aborted round cannot leave a process behind on either.
     */
    await killProcessTree(child, { graceMs: 1500 });
    this.child = null;
  }

  getAgentDir(): string | null {
    return this.agentDir;
  }

  private handleStdoutChunk(text: string): void {
    this.stdoutRemainder += text;
    let idx = this.stdoutRemainder.indexOf('\n');
    while (idx !== -1) {
      const line = this.stdoutRemainder.slice(0, idx);
      this.stdoutRemainder = this.stdoutRemainder.slice(idx + 1);
      const parsed = parsePiJsonlLine(line);
      if (parsed) {
        this.emit(parsed);
      }
      idx = this.stdoutRemainder.indexOf('\n');
    }
  }

  private emit(event: CodingStreamEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
