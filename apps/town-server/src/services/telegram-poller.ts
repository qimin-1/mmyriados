/**
 * Telegram long-polling intake.
 *
 * A webhook needs a public HTTPS endpoint; a home server behind NAT has none, so
 * the only workable intake for Telegram is `getUpdates`. This polls the Bot API
 * directly and feeds each update into the same intent path the HTTP callback
 * uses, so an approval tapped in Telegram and one tapped in Feishu end up in the
 * same decision function.
 *
 * No SDK: the two Bot API calls are plain `fetch` against a URL built from the
 * configured token. The token never leaves this module.
 */
import type { ImIntent } from './im-callback.js';
import { parseTelegramUpdate } from './im-callback.js';

export interface TelegramPollerDeps {
  readonly token: string;
  /** Handles one parsed intent; returns what happened, for logging only. */
  readonly onIntent: (intent: ImIntent, raw: unknown) => Promise<string>;
  /** Called when a poll fails; the loop keeps the last offset and retries. */
  readonly onError: (message: string) => void;
  /** Base API URL; overridable so a test can point at a local stub. */
  readonly apiBase?: string;
  /** How long Telegram should hold the request open, in seconds. */
  readonly longPollSeconds?: number;
}

export interface TelegramPollerHandle {
  stop(): void;
}

/**
 * Starts the loop and returns a handle.
 *
 * The offset advances past every update whether or not it produced an intent: a
 * malformed update re-fetched forever would wedge the poll, and Telegram only
 * drops an update once a later `offset` is confirmed.
 */
export function startTelegramPoller(deps: TelegramPollerDeps): TelegramPollerHandle {
  const apiBase = deps.apiBase ?? 'https://api.telegram.org';
  const longPoll = Math.max(1, Math.min(50, deps.longPollSeconds ?? 25));
  let offset = 0;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const schedule = (): void => {
    if (stopped) return;
    // One second between rounds after any result; the long poll itself is what
    // makes this cheap, and a tight loop here would be a rate-limit hazard.
    timer = setTimeout(() => void poll(), 1_000);
    timer.unref?.();
  };

  const poll = async (): Promise<void> => {
    if (stopped) return;
    try {
      const url =
        `${apiBase}/bot${deps.token}/getUpdates?timeout=${String(longPoll)}` +
        (offset > 0 ? `&offset=${String(offset)}` : '');
      const res = await fetch(url, { signal: AbortSignal.timeout((longPoll + 15) * 1_000) });
      if (!res.ok) {
        deps.onError(`HTTP ${String(res.status)}`);
        schedule();
        return;
      }
      const body = (await res.json()) as {
        ok?: boolean;
        result?: Array<{ update_id?: number }>;
        description?: string;
      };
      if (!body.ok) {
        deps.onError(body.description ?? 'getUpdates returned ok=false');
        schedule();
        return;
      }
      for (const update of body.result ?? []) {
        if (typeof update.update_id === 'number') offset = Math.max(offset, update.update_id + 1);
        const intent = parseTelegramUpdate(update);
        if (!intent) continue;
        await deps.onIntent(intent, update).catch((err: unknown) => {
          deps.onError(err instanceof Error ? err.message : String(err));
          return 'failed';
        });
      }
      schedule();
    } catch (err) {
      deps.onError(err instanceof Error ? err.message : String(err));
      schedule();
    }
  };

  void poll();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}