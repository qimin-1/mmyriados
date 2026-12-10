/**
 * Starts the Telegram long poll when the channel is configured for polling.
 *
 * Kept out of `index.ts` for two reasons: the entrypoint is under an 800-line
 * architecture rail, and the decision "should a poller run at all" is a policy
 * question that belongs next to the channel config rather than in the boot
 * sequence.
 *
 * A channel runs in polling mode when it is enabled and has no public callback
 * URL — a home server behind NAT cannot receive a webhook, so asking Telegram to
 * hold the connection open is the only intake it has.
 */
import {
  startTelegramPoller,
  type TelegramPollerHandle,
} from './telegram-poller.js';

export interface TelegramIntakeDeps {
  /** Current channel list, read once at boot. */
  readonly channels: readonly unknown[];
  /** The channel's own vault secret, used as the Bot API token. */
  readonly tokenFor: (secretAlias: string) => string | null;
  /** Applies a parsed intent; returns a short description for the log. */
  readonly onIntent: (intent: {
    kind: string;
    approvalId?: string;
    text?: string;
  }) => Promise<string>;
  readonly onError: (message: string) => void;
  /** Overridable so a test can point at a local stub. */
  readonly apiBase?: string;
}

export interface TelegramChannelShape {
  kind?: string;
  enabled?: boolean;
  secretAlias?: string;
  callbackUrl?: string;
  mode?: string;
}

/**
 * Returns a handle when a poller was started, null when the channel is not in
 * polling mode. Never throws: a failure to start is reported and the town boots.
 */
export function startTelegramIntake(
  deps: TelegramIntakeDeps,
): TelegramPollerHandle | null {
  const channel = deps.channels.find(
    (row) => (row as TelegramChannelShape).kind === 'TELEGRAM',
  ) as TelegramChannelShape | undefined;
  if (!channel || channel.enabled === false) return null;

  // A configured public callback wins: pushing is cheaper than polling and the
  // webhook path already verifies the secret token.
  const pollingExplicit = channel.mode === 'POLLING';
  const hasCallback = typeof channel.callbackUrl === 'string' && channel.callbackUrl.length > 0;
  if (!pollingExplicit && hasCallback) return null;

  const alias = channel.secretAlias;
  if (!alias) return null;
  const token = deps.tokenFor(alias);
  if (!token) return null;

  return startTelegramPoller({
    token,
    onIntent: (intent, raw) =>
      deps.onIntent({
        kind: intent.kind,
        ...('approvalId' in intent ? { approvalId: intent.approvalId } : {}),
        ...('text' in intent ? { text: intent.text } : {}),
      }).then((detail) => {
        void raw;
        return detail;
      }),
    onError: deps.onError,
    ...(deps.apiBase ? { apiBase: deps.apiBase } : {}),
  });
}

/** Reads `im.channels` from the config store; [] on any failure. */
export async function loadImChannels(store: {
  getValue(key: string): Promise<unknown>;
}): Promise<readonly unknown[]> {
  return store
    .getValue('im.channels')
    .then((value) => (Array.isArray(value) ? value : []))
    .catch(() => []);
}

export interface TelegramIntentPorts {
  /** Queues a directive addressed to the mayor. */
  readonly queueDirective: (text: string) => Promise<void>;
  /** Applies an approval verdict. Returns false when the request was gone. */
  readonly decideApproval: (approvalId: string, approve: boolean) => Promise<boolean>;
}

/**
 * Turns a parsed Telegram intent into one town action.
 *
 * Lives here rather than at the call site so `index.ts` keeps only the wiring:
 * the entrypoint is under the 800-line rail and the intent→action mapping is
 * policy, not boot sequence.
 */
export async function applyTelegramIntent(
  intent: { kind: string; approvalId?: string; text?: string },
  ports: TelegramIntentPorts,
): Promise<string> {
  if (intent.kind === 'CHAT' && intent.text) {
    await ports.queueDirective(intent.text);
    return 'directive queued';
  }
  if (intent.approvalId && (intent.kind === 'APPROVE' || intent.kind === 'REJECT')) {
    const applied = await ports.decideApproval(intent.approvalId, intent.kind === 'APPROVE');
    return applied ? `approval ${intent.kind.toLowerCase()}` : 'approval already settled';
  }
  return 'ignored';
}

/** Everything the boot sequence needs to hand the intake, in one object. */
export interface TelegramBootDeps extends TelegramIntentPorts {
  readonly channels: readonly unknown[];
  readonly secretFor: (alias: string) => string | null;
  readonly warn: (reason: string) => void;
}

/** The narrow pool surface used for the approval write. */
export interface ApprovalDecisionPort {
  readonly decide: (approvalId: string, approve: boolean) => Promise<boolean>;
}

/**
 * Boot-time entry point: decides on polling and starts it in one call.
 *
 * Returns null when nothing was started, so the entrypoint is a single
 * statement plus a nullable handle it can stop on shutdown.
 */
export async function bootTelegramIntake(
  deps: TelegramBootDeps,
): Promise<TelegramPollerHandle | null> {
  return startTelegramIntake({
    channels: deps.channels,
    tokenFor: deps.secretFor,
    onIntent: (intent) => applyTelegramIntent(intent, deps),
    onError: deps.warn,
  });
}

export interface TelegramTownPorts {
  /** Enqueues one event. */
  readonly enqueue: (input: {
    eventType: string;
    targetAgentId: string;
    urgent: boolean;
    priority: number;
    payload: Record<string, unknown>;
  }) => Promise<unknown>;
  /**
   * Applies one approval verdict. The caller passes the town's own
   * `decideApprovalTx`, so a chat decision gets the same PENDING guard and the
   * same side effects as one made in the console — this module holds no SQL.
   */
  readonly decideApproval: (approvalId: string, approve: boolean) => Promise<boolean>;
  readonly warn: (reason: string) => void;
}

/**
 * The three callbacks the boot sequence would otherwise spell out inline.
 *
 * Building them here keeps the entrypoint at one call and keeps the SQL beside
 * the policy that decides when to run it.
 */
export function telegramTownPorts(ports: TelegramTownPorts): TelegramIntentPorts & {
  warn: (reason: string) => void;
} {
  return {
    queueDirective: async (text) => {
      await ports.enqueue({
        eventType: 'USER_DIRECTIVE',
        targetAgentId: 'mayor',
        urgent: true,
        priority: 100,
        payload: { directiveText: text, fromIm: 'TELEGRAM_POLL' },
      });
    },
    decideApproval: async (approvalId, approve) => ports.decideApproval(approvalId, approve),
    warn: ports.warn,
  };
}

/**
 * One call the boot sequence makes, given the pieces it already owns.
 *
 * Kept as a factory so `index.ts` carries one statement instead of six inline
 * callbacks; the entrypoint is under an 800-line architecture rail.
 */
export async function bootTelegramFromTown(input: {
  readonly configStore: { getValue(key: string): Promise<unknown> };
  readonly secretFor: (alias: string) => string | null;
  readonly enqueue: TelegramTownPorts['enqueue'];
  readonly decideApproval: TelegramTownPorts['decideApproval'];
  readonly warn: TelegramTownPorts['warn'];
}): Promise<TelegramPollerHandle | null> {
  return bootTelegramIntake({
    channels: await loadImChannels(input.configStore),
    secretFor: input.secretFor,
    ...telegramTownPorts({
      enqueue: input.enqueue,
      decideApproval: input.decideApproval,
      warn: input.warn,
    }),
  });
}
