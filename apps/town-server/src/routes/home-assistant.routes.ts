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

/**
 * Refuses a bridge URL that points back at this server or at nothing.
 *
 * A Home Assistant instance is a LAN appliance, so private ranges are legitimate
 * and stay allowed. Loopback, link-local, unspecified and multicast are not: those
 * are the addresses that make this route a way to reach the server's own services
 * (spec §6.1 — every outbound call checks its host first).
 */
export function bridgeUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `bridge URL is not a valid URL: ${raw.slice(0, 60)}`;
  }
  // The saved bridge URL is ws(s) and the REST call is derived from it, so ws(s)
  // is a legitimate form here even though the only call ever made is http(s).
  const scheme = url.protocol;
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ws:' && scheme !== 'wss:') {
    return `bridge URL must be http(s) or ws(s), got ${scheme}`;
  }
  const host = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) {
    return 'bridge URL must not be loopback or empty';
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return 'bridge URL must not be loopback (127.0.0.0/8)';
    if (a === 0) return 'bridge URL must not be the unspecified address (0.0.0.0/8)';
    if (a === 169 && b === 254) return 'bridge URL must not be link-local (169.254.0.0/16)';
    if (a >= 224) return 'bridge URL must not be multicast or reserved';
    return null;
  }
  if (host === '::' || host === '::1' || host.startsWith('fe80:') || host.startsWith('ff')) {
    return 'bridge URL must not be loopback, link-local or multicast';
  }
  // A bare hostname is fine; DNS is resolved by the bridge, not here.
  return null;
}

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
    const problem = bridgeUrlProblem(value.url);
    if (problem) ctx.addIssue({ code: 'custom', path: ['url'], message: problem });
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
    const problem = bridgeUrlProblem(httpBase);
    if (problem) {
      return reply.code(400).send({ error: 'UNSAFE_BRIDGE_URL', message: problem });
    }
    const target = `${httpBase}/api/services/${parsed.data.domain}/${parsed.data.service}`;
    try {
      const res = await fetch(target, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ entity_id: parsed.data.entityId }),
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
