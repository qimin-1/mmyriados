/**
 * Provider adapters. Each one only knows how to turn an ImMessage into one HTTP
 * POST; retry, quiet hours and redaction are the notifier's job.
 */
import type { ImChannel, ImChannelConfig, ImMessage } from './types.js';

/** Narrow fetch usage so tests can inject a deterministic transport. */
export type Fetcher = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const DEFAULT_TIMEOUT_MS = 10_000;

async function post(
  fetcher: Fetcher,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<{ ok: boolean; detail?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res.ok) return { ok: true };
    // Truncate: a provider error page must not flood the log.
    return { ok: false, detail: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Feishu (Lark) incoming webhook.
 *
 * An approval card carries real buttons. `action` is the interactive element whose
 * `value` the platform echoes back to the callback URL, so the payload here is the
 * same `APPROVE:<id>` / `REJECT:<id>` string `parseImIntent` reads — a button that
 * sent something else would be a dead end dressed as a control.
 */
function feishu(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return {
    kind: 'FEISHU',
    async send(message: ImMessage) {
      const actions = message.actions ?? [];
      return post(fetcher, config.options?.['webhookUrl'] ?? '', {}, {
        msg_type: 'interactive',
        card: {
          header: { title: { tag: 'plain_text', content: message.title } },
          elements: [
            { tag: 'div', text: { tag: 'lark_md', content: message.body } },
            ...(actions.length > 0
              ? [
                  {
                    tag: 'action',
                    actions: actions.map((action) => ({
                      tag: 'button',
                      text: { tag: 'plain_text', content: action.label },
                      type: action.tone === 'approve' ? 'primary' : 'danger',
                      value: { action: action.data },
                    })),
                  },
                ]
              : []),
          ],
        },
      });
    },
  };
}

/** WeCom (enterprise WeChat) group robot. */
function wecom(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return {
    kind: 'WECOM',
    async send(message: ImMessage) {
      return post(fetcher, config.options?.['webhookUrl'] ?? '', {}, {
        msgtype: 'markdown',
        markdown: { content: `**${message.title}**\n${message.body}` },
      });
    },
  };
}

/** DingTalk robot (markdown). */
function dingtalk(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return {
    kind: 'DINGTALK',
    async send(message: ImMessage) {
      return post(fetcher, config.options?.['webhookUrl'] ?? '', {}, {
        msgtype: 'markdown',
        markdown: { title: message.title, text: `### ${message.title}\n\n${message.body}` },
      });
    },
  };
}

/**
 * Telegram bot API.
 *
 * Approval cards carry an inline keyboard. `callback_data` is capped at 64 bytes by
 * Telegram, and `APPROVE:<uuid>` is 44 of them, so the id travels whole.
 */
function telegram(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return {
    kind: 'TELEGRAM',
    async send(message: ImMessage) {
      const token = config.options?.['botToken'] ?? '';
      const chatId = config.options?.['chatId'] ?? '';
      if (!token || !chatId) return { ok: false, detail: 'telegram not configured' };
      const actions = message.actions ?? [];
      // The token is part of the path by Telegram's API design; never logged.
      return post(
        fetcher,
        `https://api.telegram.org/bot${token}/sendMessage`,
        {},
        {
          chat_id: chatId,
          text: `${message.title}\n\n${message.body}`,
          parse_mode: 'Markdown',
          ...(actions.length > 0
            ? {
                reply_markup: {
                  inline_keyboard: [
                    actions.map((action) => ({ text: action.label, callback_data: action.data })),
                  ],
                },
              }
            : {}),
        },
      );
    },
  };
}

/** Bark (iOS push). */
function bark(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return {
    kind: 'BARK',
    async send(message: ImMessage) {
      const base = config.options?.['serverUrl'] ?? 'https://api.day.app';
      const key = config.options?.['deviceKey'] ?? '';
      if (!key) return { ok: false, detail: 'bark not configured' };
      return post(fetcher, `${base}/${key}`, {}, {
        title: message.title,
        body: message.body,
        group: 'AI Town',
      });
    },
  };
}

const BUILDERS: Record<
  ImChannelConfig['kind'],
  (config: ImChannelConfig, fetcher: Fetcher) => ImChannel
> = {
  FEISHU: feishu,
  WECOM: wecom,
  DINGTALK: dingtalk,
  TELEGRAM: telegram,
  BARK: bark,
};

export function buildChannel(config: ImChannelConfig, fetcher: Fetcher): ImChannel {
  return BUILDERS[config.kind](config, fetcher);
}
