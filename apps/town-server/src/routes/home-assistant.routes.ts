/**
 * Home Assistant bridge endpoints (spec §1.1 / §6.1).
 *
 * Four operations, each with one job:
 *   * read the saved config (never the token — the token lives in the vault);
 *   * save it, which restarts the bridge immediately rather than at next boot;
 *   * report the live status so a dead bridge is visible;
 *   * list the entity rows the bridge has written.
 *
 * The token is written through the existing vault route by alias; this module
 * refuses to accept a plaintext token in a body, because a token that travels
 * through this route would also travel through its logs.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { TownServerContext } from '../context.js';
import type { HomeAssistantService } from '../services/home-assistant-service.js';
import { checkConfiguredUrl } from '../services/configured-url-guard.js';

/** The bridge is saved as ws(s); its REST target derives from that string. */
const BRIDGE_PROTOCOLS: readonly string[] = ['ws:', 'wss:', 'http:', 'https:'];

const SaveConfigSchema = z
  .object({
    enabled: z.boolean(),
    url: z.string().trim().max(512),
    tokenAlias: z.string().trim().min(1).max(64),
  })
  // Checked here so a loopback or link-local address is refused when it is typed,
  // not on the first service call hours later.
  .superRefine((value, ctx) => {
    if (!value.enabled || value.url.length === 0) return;
    const check = checkConfiguredUrl(value.url, BRIDGE_PROTOCOLS);
    if (!check.ok) ctx.addIssue({ code: 'custom', path: ['url'], message: check.reason ?? 'invalid' });
  });

export function registerHomeAssistantRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
  haService: HomeAssistantService | null,
): void {
  app.get('/api/perception/home-assistant', async () => {
    if (!haService) {
      return { configured: false, config: null, status: null, entities: [] };
    }
    const config = await haService.readConfig();
    return {
      configured: config.enabled,
      // The alias is safe to return; the token it names is not.
      config,
      status: haService.status(),
      entities: await haService.listEntities(),
    };
  });

  app.put('/api/perception/home-assistant', async (request, reply) => {
    if (!haService) {
      return reply.code(503).send({ error: 'NOT_WIRED', message: 'Home Assistant 桥未装配' });
    }
    const parsed = SaveConfigSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const result = await haService.saveConfig({
      enabled: parsed.data.enabled,
      url: parsed.data.url,
      tokenAlias: parsed.data.tokenAlias,
      updatedBy: 'owner',
    });
    if (!result.ok) {
      return reply.code(400).send({ error: 'CONFIG_REJECTED', message: result.reason });
    }
    // The bridge connects asynchronously; the status it returns is the state at
    // the moment the socket was created, not a promise that it is subscribed.
    return { ok: true, status: result.status ?? haService.status(), config: await haService.readConfig() };
  });

  /**
   * One service call, gated by the autonomy mode.
   *
   * The actual HTTP call is made here rather than in the service so the token is
   * read, used and dropped inside one function. A parked call returns the
   * approval id and performs nothing.
   */
  app.post('/api/perception/home-assistant/service-call', async (request, reply) => {
    if (!haService) {
      return reply.code(503).send({ error: 'NOT_WIRED' });
    }
    const parsed = z
      .object({
        domain: z.string().trim().regex(/^[a-z_]+$/),
        service: z.string().trim().regex(/^[a-z_]+$/),
        entityId: z.string().trim().regex(/^[a-z_]+\.[a-z0-9_]+$/),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const decision = await haService.decideServiceCall({
      ...parsed.data,
      requestedBy: 'owner',
    });
    if (decision.outcome === 'PARKED') {
      return reply.code(202).send(decision);
    }

    const config = await haService.readConfig();
    const token = ctx.vaultCipher.readAll()[config.tokenAlias];
    if (!token) {
      return reply.code(400).send({ error: 'NO_TOKEN', message: `vault 中没有 ${config.tokenAlias}` });
    }
    // HA's REST surface is http(s) while the bridge URL is ws(s).
    const httpBase = config.url.replace(/^ws/, 'http').replace(/\/api\/websocket\/?$/, '');
    /*
     * Re-checked even though the save path validates: a row written before this
     * guard existed is still in the database, and the target is built from it.
     */
    const callCheck = checkConfiguredUrl(httpBase);
    if (!callCheck.ok) {
      return reply.code(400).send({
        error: 'UNSAFE_BRIDGE_URL',
        message: callCheck.reason ?? 'invalid bridge URL',
      });
    }
    const target = `${httpBase}/api/services/${parsed.data.domain}/${parsed.data.service}`;
    try {
      const res = await fetch(target, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ entity_id: parsed.data.entityId }),
        // A reachable-but-silent bridge must not hold the Fastify handler open forever.
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      if (!res.ok) {
        return reply.code(502).send({
          error: 'HA_REJECTED',
          status: res.status,
          message: ctx.scrubber.scrub(text).slice(0, 400),
        });
      }
      return { ok: true, outcome: decision.outcome, response: ctx.scrubber.scrub(text).slice(0, 800) };
    } catch (err) {
      return reply.code(502).send({
        error: 'HA_UNREACHABLE',
        message: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)),
      });
    }
  });
}
