/**
 * IM channel settings and the test-card route.
 *
 * Chain of concern: the owner configures channels in the console, saves them to
 * `im.channels`, and then wants to know whether the webhook actually works. The
 * saved config alone proves nothing — only a real send does. `POST /api/im/test`
 * performs one, so a wrong webhook surfaces here instead of at 3am when an
 * approval card silently fails.
 *
 * The notifier reads channels at startup, so a freshly saved channel becomes
 * live after the next restart. That is reported in the response rather than
 * hidden, and the test route says so explicitly when no channel is loaded yet.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { ApprovalCardInput } from '@ai-town/zone-gateway';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  feishuChallengeReply,
  parseImIntent,
  verifyDingtalkSignature,
  verifyImSignature,
  verifyTelegramSecret,
} from '../services/im-callback.js';
import { decideApprovalTx } from '../services/approval-decision.js';
import { approvalDeps } from '../services/approval-deps.js';

const ChannelKindSchema = z.enum(['FEISHU', 'WECOM', 'DINGTALK', 'TELEGRAM', 'BARK']);

const ChannelEntrySchema = z.object({
  kind: ChannelKindSchema,
  secretAlias: z.string().trim().min(1).max(96),
  options: z.record(z.string()).optional(),
  // Telegram intake reads these top-level fields; zod used to strip them when the
  // console saved the channel, so a disabled or webhook-mode bot turned back into
  // an always-on poller on the next boot.
  enabled: z.boolean().optional(),
  callbackUrl: z.string().trim().max(512).optional(),
  mode: z.enum(['POLLING', 'WEBHOOK']).optional(),
});

const SaveChannelsSchema = z.object({
  channels: z.array(ChannelEntrySchema).max(10),
  quietHours: z
    .string()
    .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)
    .optional(),
  digestEnabled: z.boolean().optional(),
});

const TestSchema = z.object({
  kind: ChannelKindSchema.optional(),
});

export function registerImRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  /** Exact request bytes for signed callbacks; Fastify's parsed JSON loses spacing. */
  const rawCallbackBodies = new WeakMap<object, string>();

  /** Reads the current channel list without ever returning a secret value. */
  app.get('/api/im/channels', async () => {
    const configured = await ctx.configStore.getValue('im.channels').catch(() => []);
    const channels = Array.isArray(configured)
      ? configured.map((entry) => {
          const cfg = entry as {
            kind?: string;
            secretAlias?: string;
            options?: Record<string, string>;
            enabled?: boolean;
            callbackUrl?: string;
            mode?: string;
          };
          const alias = String(cfg.secretAlias ?? '');
          return {
            kind: String(cfg.kind ?? ''),
            secretAlias: alias,
            // Whether the vault can actually resolve this alias right now.
            secretResolved: alias ? ctx.vaultCipher.hasSecret(alias) : false,
            options: cfg.options ?? {},
            ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {}),
            ...(cfg.callbackUrl !== undefined ? { callbackUrl: cfg.callbackUrl } : {}),
            ...(cfg.mode !== undefined ? { mode: cfg.mode } : {}),
          };
        })
      : [];
    return {
      channels,
      quietHours: await ctx.configStore.getValue('notify.quiet_hours').catch(() => '23:30-08:00'),
      digestEnabled: await ctx.configStore
        .getValue('im.digest_enabled')
        .catch(() => true),
    };
  });

  /** Saves channels plus quiet hours and digest switch in one config patch each. */
  app.put('/api/im/channels', async (request, reply) => {
    const parsed = SaveChannelsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    // Every alias must already exist in the vault: saving a channel whose secret
    // is missing would look configured while never being able to send.
    for (const channel of parsed.data.channels) {
      if (!ctx.vaultCipher.hasSecret(channel.secretAlias)) {
        return reply.code(400).send({
          error: 'SECRET_NOT_FOUND',
          message: 'Vault has no secret named ' + channel.secretAlias,
        });
      }
    }

    await ctx.configStore.patchConfig('im.channels', parsed.data.channels, 'OWNER');
    if (parsed.data.quietHours !== undefined) {
      await ctx.configStore.patchConfig('notify.quiet_hours', parsed.data.quietHours, 'OWNER');
    }
    if (parsed.data.digestEnabled !== undefined) {
      await ctx.configStore.patchConfig('im.digest_enabled', parsed.data.digestEnabled, 'OWNER');
    }

    /*
     * Apply the change now.
     *
     * The notifier used to be built once at boot, so this answered
     * "appliesAfterRestart: true" and an operator who had just configured a bot
     * could not send a test card without restarting the server. Rebuilding the
     * channel objects here is cheap and makes the screen honest.
     */
    const liveChannels = await ctx.buildImChannels().catch(() => []);
    ctx.imNotifier.reload({
      channels: liveChannels,
      ...(parsed.data.quietHours !== undefined ? { quietHoursSpec: parsed.data.quietHours } : {}),
    });

    return {
      ok: true,
      channels: parsed.data.channels.length,
      appliesAfterRestart: false,
      loadedKinds: ctx.imNotifier.loadedKinds(),
    };
  });

  /**
   * Sends one real test card.
   *
   * Reports honestly: a channel that is configured but not loaded yet, a channel
   * whose send fails, and a successful send are three distinct answers.
   */
  /*
   * Inbound callback from a chat app.
   *
   * An approval card sent to Feishu/WeCom/DingTalk/Telegram used to be a dead
   * end: the platforms POST back when a button is tapped and nothing listened,
   * so the owner had to open the console anyway. This accepts the callback,
   * verifies the provider's HMAC over the raw body, and applies the same
   * decision the HTTP route does.
   *
   * The signing secret is the channel's own vault secret, so a callback is only
   * trusted if that channel is configured — an unconfigured provider cannot be
   * forged into an approval.
   */
  app.post(
    '/api/im/callback/:provider',
    {
      /*
       * Keep the exact bytes the provider signed.
       *
       * Fastify parses the JSON body and the route used to re-serialize it with
       * JSON.stringify before checking the HMAC. A provider whose body contained
       * any whitespace or escaping difference therefore failed verification even
       * though its signature over the raw bytes was correct. Re-streaming the
       * captured bytes lets the default JSON parser still produce request.body.
       */
      preParsing: async (request, _reply, payload) => {
        const chunks: Buffer[] = [];
        for await (const chunk of payload) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        }
        const buffer = Buffer.concat(chunks);
        rawCallbackBodies.set(request, buffer.toString('utf8'));
        return Readable.from(buffer);
      },
    },
    async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const known = ['FEISHU', 'WECOM', 'DINGTALK', 'TELEGRAM'] as const;
    const typed = known.find((row) => row === provider.toUpperCase());
    if (!typed) {
      rawCallbackBodies.delete(request);
      return reply.code(404).send({ error: 'UNKNOWN_PROVIDER', provider });
    }

    const rawBody =
      rawCallbackBodies.get(request) ??
      (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));
    rawCallbackBodies.delete(request);
    const channels = await ctx.configStore
      .getValue('im.channels')
      .then((value) => (Array.isArray(value) ? value : []))
      .catch(() => []);
    const channel = channels.find(
      (row) => (row as { kind?: string }).kind === typed,
    ) as { secretAlias?: string } | undefined;
    if (!channel?.secretAlias) {
      return reply.code(404).send({ error: 'CHANNEL_NOT_CONFIGURED', provider: typed });
    }

    const secret = ctx.vaultCipher.readAll()[channel.secretAlias];
    if (!secret) {
      return reply.code(503).send({ error: 'SIGNING_SECRET_UNAVAILABLE', provider: typed });
    }

    /*
     * Feishu answers a URL-verification handshake before any signature check:
     * the platform is proving it owns the endpoint, and it has not signed
     * anything yet. The token is compared against the configured secret, so an
     * anonymous caller still cannot make the endpoint echo.
     */
    const challenge = feishuChallengeReply(request.body, secret);
    if (challenge) {
      return reply.code(200).send(challenge);
    }

    /*
     * Each platform authenticates its own way, and a body HMAC is only correct
     * for the custom relay. DingTalk signs `timestamp + "\n" + secret` into the
     * QUERY STRING; Telegram sends a shared `secret_token` header and never
     * signs the body. Trying the generic HMAC against those two could never
     * succeed, which is why a real callback was always rejected.
     */
    const verified =
      typed === 'DINGTALK'
        ? verifyDingtalkSignature({
            timestamp: (request.query as { timestamp?: string }).timestamp,
            sign: (request.query as { sign?: string }).sign,
            secret,
          })
        : typed === 'TELEGRAM'
          ? verifyTelegramSecret({
              headerValue: request.headers['x-telegram-bot-api-secret-token'] as
                | string
                | undefined,
              secret,
            })
          : verifyImSignature({
              rawBody,
              signatureHeader:
                (request.headers['x-town-signature'] as string | undefined) ??
                (request.headers['x-signature'] as string | undefined),
              secret,
            });
    if (!verified.ok) {
      ctx.wsHub.publishAlert('TOAST_WARNING', {
        reason: `IM ${typed} callback rejected: ${verified.reason ?? 'bad signature'}`,
      });
      return reply.code(401).send({ error: 'BAD_SIGNATURE', reason: verified.reason });
    }

    const intent = parseImIntent(typed, request.body);
    if (!intent) {
      return reply.code(400).send({ error: 'UNHANDLED_CALLBACK' });
    }

    if (intent.kind === 'CHAT') {
      const text = ctx.scrubber.scrub(intent.text).slice(0, 2000);
      await ctx.eventQueue.enqueueEvent(ctx.pool, {
        eventType: 'USER_DIRECTIVE',
        targetAgentId: 'mayor',
        priority: 100,
        payload: { directiveText: text, fromIm: typed },
      });
      return { ok: true, handled: 'CHAT', queuedFor: 'mayor' };
    }

    const result = await decideApprovalTx({
      ...approvalDeps(ctx, `IM:${typed}`),
      approvalId: intent.approvalId,
      decision: intent.kind === 'APPROVE' ? 'APPROVED' : 'REJECTED',
    });

    return result.ok
      ? { ok: true, handled: intent.kind, effects: result.effects }
      : { ok: false, handled: intent.kind, reason: result.reason };
    },
  );

  app.post('/api/im/test', async (request, reply) => {
    const parsed = TestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const configured = await ctx.configStore.getValue('im.channels').catch(() => []);
    const channels = Array.isArray(configured) ? configured : [];
    if (channels.length === 0) {
      return reply.code(409).send({
        error: 'NO_CHANNEL_CONFIGURED',
        message: 'Save at least one IM channel before sending a test card',
      });
    }

    const wanted = parsed.data.kind;
    const targets = wanted
      ? channels.filter((entry) => (entry as { kind?: string }).kind === wanted)
      : channels;
    if (targets.length === 0) {
      return reply.code(404).send({
        error: 'CHANNEL_NOT_CONFIGURED',
        message: 'No configured channel of kind ' + wanted,
      });
    }

    const card = {
      approvalId: '00000000-0000-4000-8000-000000000000',
      riskCategory: 'PROD_CONFIG',
      actionSummary: 'IM 渠道连通性自检',
      taskId: null,
      zoneId: 'zone.citadel',
      createdAt: new Date().toISOString(),
    } satisfies ApprovalCardInput;
    let result;
    if (wanted) {
      // Scope the fan-out to the requested kind, then restore the live channel set.
      const liveChannels = await ctx.buildImChannels().catch(() => []);
      ctx.imNotifier.reload({ channels: liveChannels.filter((c) => c.kind === wanted) });
      try {
        result = await ctx.imNotifier.sendApprovalCard(card);
      } finally {
        ctx.imNotifier.reload({ channels: liveChannels });
      }
    } else {
      result = await ctx.imNotifier.sendApprovalCard(card);
    }

    // A send that reaches no channel means the notifier was built before the
    // config was saved; that is the most common real cause, so name it.
    if (result.delivered === 0) {
      return reply.code(202).send({
        ok: false,
        delivered: 0,
        failed: result.failed,
        reason: result.reason ?? 'NOT_DELIVERED',
        message: 'No live channel accepted the card; restart the service after saving',
      });
    }
    return { ok: true, delivered: result.delivered, failed: result.failed };
  });
}
