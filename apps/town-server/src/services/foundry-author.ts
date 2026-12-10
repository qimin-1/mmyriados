/**
 * Drives the coding agent for one authoring round.
 *
 * Separated from the orchestrator so the round logic (scaffold, validate, smoke,
 * publish) reads without RPC plumbing, and so a different coding agent could be
 * swapped in without touching the loop.
 *
 * Two provider realities this handles:
 *   * the agent reports `handled` when it decided not to start a run — that is a
 *     failure, never a success with an unchanged scaffold
 *   * the model may emit tool calls as DSML markers inside its text (full-width
 *     pipes), so the marker parser runs over the streamed text to count real
 *     tool executions
 */
import path from 'node:path';

import { hasMarkerToolCalls } from './marker-tool-calls.js';
import { PROXY_PROVIDER_ID, writeModelsJson } from './foundry-models-json.js';

export interface AuthorRoundInput {
  readonly taskId: string;
  readonly workdir: string;
  readonly prompt: string;
  readonly timeoutMs: number;
}

export interface AuthorRoundResult {
  readonly ok: boolean;
  readonly reason: string;
  /** How many tool executions the agent reported. */
  readonly toolRuns: number;
}

export interface AuthorDeps {
  /** Absolute path to the pi CLI entry point inside the runtime sandbox. */
  readonly piCliPath: string;
  /** Directory used by pi for its own state; must be inside the sandbox. */
  readonly agentDir: string;
  /** Mints a short-lived proxy token for this task. */
  readonly issueProxyToken: (taskId: string) => string;
  /** Local blind-fill proxy base URL the agent must talk to. */
  readonly proxyBaseUrl: string;
  /** Model ids the agent may select. */
  readonly modelIds: readonly string[];
  /**
   * Optional egress proxy for the agent's own source search (spec 7.2.1 keeps the
   * proxy configurable). Read per round so a config edit applies without restart.
   */
  readonly getNetworkProxy?: () => Promise<string | null>;
  /** Loads the RPC client class from the sandbox (pi is not a repo dependency). */
  readonly loadClient: () => Promise<{
    new (options: {
      cliPath: string;
      cwd: string;
      provider: string;
      model: string;
      args: string[];
      env: Record<string, string>;
    }): {
      start(): Promise<void>;
      stop(): Promise<void>;
      prompt(text: string): Promise<string>;
      onEvent(handler: (event: unknown) => void): () => void;
      getStderr(): string;
    };
  }>;
}

/**
 * Rejects when `promise` takes longer than `ms`.
 *
 * `client.prompt()` resolves only when pi acknowledges the message; if the
 * child dies first, that promise can stay pending forever and the round —
 * and with it the task — hangs in RUNNING with no process behind it. The round
 * budget has to bound the whole round, not only the settle wait after it.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Adapts the pi RPC client to the round contract the orchestrator uses. */
export class FoundryAuthor {
  private lastDisposition: string | null = null;

  constructor(private readonly deps: AuthorDeps) {}

  /** The disposition pi reported last round, for diagnostics in the failure text. */
  get disposition(): string | null {
    return this.lastDisposition;
  }

  /**
   * Proxy env for the agent's own search. A local proxy is the normal case, so
   * private hosts are allowed here; only the scheme is constrained.
   */
  private async networkProxyEnv(): Promise<Record<string, string>> {
    if (!this.deps.getNetworkProxy) return {};
    const raw = await this.deps.getNetworkProxy().catch(() => null);
    if (!raw) return {};
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return {};
      return { HTTPS_PROXY: raw, HTTP_PROXY: raw };
    } catch {
      return {};
    }
  }

  async runRound(input: AuthorRoundInput): Promise<AuthorRoundResult> {
    const Client = await this.deps.loadClient();
    const proxyToken = this.deps.issueProxyToken(input.taskId);

    // pi refuses to start without a provider definition, and the definition must
    // be regenerated each round: the model list follows the town's routing table.
    await writeModelsJson({
      agentDir: this.deps.agentDir,
      proxyBaseUrl: this.deps.proxyBaseUrl,
      modelIds: this.deps.modelIds,
    });

    const client = new Client({
      cliPath: this.deps.piCliPath,
      cwd: input.workdir,
      provider: PROXY_PROVIDER_ID,
      model: 'town-workhorse',
      // pi needs the provider spelled out: the model id alone leaves it looking
      // for a built-in provider and it refuses to start.
      args: ['--no-session', '--provider', PROXY_PROVIDER_ID, '--model', 'town-workhorse'],
      // Minimal, secret-free environment: no TOWN_MASTER_KEY, no DATABASE_URL.
      env: {
        PATH:
          path.dirname(this.deps.piCliPath) + ':/usr/local/bin:/usr/bin:/bin',
        LANG: 'C.UTF-8',
        PI_CODING_AGENT_DIR: this.deps.agentDir,
        TOWN_PROXY_TOKEN: proxyToken,
        ...(await this.networkProxyEnv()),
      },
    });

    let settled = false;
    let toolRuns = 0;
    let lastText = '';

    const unsubscribe = client.onEvent((event) => {
      const type = String((event as { type?: unknown }).type ?? '');
      if (type === 'agent_settled') settled = true;

      // A tool run can be reported structurally or only as marker text.
      if (type === 'tool_execution_start') toolRuns += 1;

      const text =
        (event as { text?: unknown }).text ??
        (event as { assistantMessageEvent?: { delta?: unknown } }).assistantMessageEvent?.delta;
      if (typeof text === 'string') {
        lastText = text;
        if (hasMarkerToolCalls(text)) toolRuns += 1;
      }
    });

    try {
      const startedAt = Date.now();
      await client.start();
      const disposition = await withTimeout(
        client.prompt(input.prompt),
        Math.max(1_000, input.timeoutMs - (Date.now() - startedAt)),
        'agent did not acknowledge the prompt within ' +
          String(input.timeoutMs) +
          'ms (no process behind the round)',
      );
      this.lastDisposition = String(disposition);

      if (disposition === 'handled') {
        // No run started: the scaffold is untouched, so this round produced nothing.
        return {
          ok: false,
          reason: 'agent reported handled without starting a run (nothing authored)',
          toolRuns,
        };
      }

      const deadline = startedAt + input.timeoutMs;
      while (!settled && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      if (!settled) {
        return {
          ok: false,
          reason:
            'agent did not settle within ' +
            String(input.timeoutMs) +
            'ms (toolRuns=' +
            String(toolRuns) +
            ', last=' +
            lastText.slice(-200) +
            ')',
          toolRuns,
        };
      }

      if (toolRuns === 0) {
        // A settled run that executed no tool cannot have written any file.
        // The model's own last words are the only way to tell a refusal from a
        // missing tool-call channel, so they travel with the failure.
        return {
          ok: false,
          reason:
            'agent settled without executing a single tool (no files written)' +
            ' | last=' +
            lastText.slice(-400) +
            ' | stderr=' +
            client.getStderr().slice(-400),
          toolRuns,
        };
      }

      return { ok: true, reason: '', toolRuns };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stderr = client.getStderr().slice(-500);
      return { ok: false, reason: message + ' | stderr: ' + stderr, toolRuns };
    } finally {
      unsubscribe();
      await client.stop().catch(() => undefined);
    }
  }
}
