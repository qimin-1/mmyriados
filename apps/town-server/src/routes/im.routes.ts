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
import type { FastifyInstance } from 'fastify';
import type { ApprovalCardInput } from '@ai-town/zone-gateway';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';

const ChannelKindSchema = z.enum(['FEISHU', 'WECOM', 'DINGTALK', 'TELEGRAM', 'BARK']);

const ChannelEntrySchema = z.object({
  kind: ChannelKindSchema,
  secretAlias: z.string().trim().min(1).max(96),
  options: z.record(z.string()).optional(),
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
  /** Reads the current channel list without ever returning a secret value. */
  app.get('/api/im/channels', async () => {
    const configured = await ctx.configStore.getValue('im.channels').catch(() => []);
    const channels = Array.isArray(configured)
      ? configured.map((entry) => {
          const cfg = entry as { kind?: string; secretAlias?: string; options?: Record<string, string> };
          const alias = String(cfg.secretAlias ?? '');
          return {
            kind: String(cfg.kind ?? ''),
            secretAlias: alias,
            // Whether the vault can actually resolve this alias right now.
            secretResolved: alias ? ctx.vaultCipher.hasSecret(alias) : false,
            options: cfg.options ?? {},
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

    return {
      ok: true,
      channels: parsed.data.channels.length,
      // The notifier is built at boot, so say when the change takes effect.
      appliesAfterRestart: true,
    };
  });

  /**
   * Sends one real test card.
   *
   * Reports honestly: a channel that is configured but not loaded yet, a channel
   * whose send fails, and a successful send are three distinct answers.
   */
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

    const result = await ctx.imNotifier.sendApprovalCard({
      approvalId: '00000000-0000-4000-8000-000000000000',
      riskCategory: 'PROD_CONFIG',
      actionSummary: 'IM 渠道连通性自检',
      taskId: null,
      zoneId: 'zone.citadel',
      createdAt: new Date().toISOString(),
    } satisfies ApprovalCardInput);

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
