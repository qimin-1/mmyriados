import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuthHook } from './auth-hook.js';
import type { TownServerContext } from './context.js';
import { registerAgentsChatRoutes } from './routes/agents-chat.routes.js';
import { registerAuthBootstrapRoutes } from './routes/auth-bootstrap.routes.js';
import { registerKnowledgeBackupRoutes } from './routes/knowledge-backup.routes.js';
import { registerModelsVaultRoutes } from './routes/models-vault.routes.js';
import { registerImRoutes } from './routes/im.routes.js';
import { registerAuditRoutes } from './routes/audit.routes.js';
import { registerEdgePairingRoutes } from './routes/edge-pairing.routes.js';
import { registerStrategyRoutes } from './routes/strategy.routes.js';
import { registerOperationsRoutes } from './routes/operations.routes.js';
import { registerZonesFoundryRoutes } from './routes/zones-foundry.routes.js';

export interface BuildTownAppOptions {
  readonly serveStatic?: boolean;
  readonly staticDistDir?: string;
  readonly logger?: boolean;
}

/**
 * Which browser origins may hold a credentialed session.
 *
 * Allowed: no Origin at all (native app, CLI, same-origin navigation), loopback,
 * RFC1918 LAN hosts, and anything explicitly listed in TOWN_ALLOWED_ORIGINS.
 * Everything else is refused, because the session cookie travels with the call.
 */
function isAllowedCorsOrigin(origin: string | undefined): boolean {
  if (!origin) return true;

  const allowlist = (process.env['TOWN_ALLOWED_ORIGINS'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (allowlist.includes(origin)) return true;

  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }

  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;

  return false;
}

export async function buildTownApp(
  ctx: TownServerContext,
  options: BuildTownAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 32 * 1024 * 1024,
  });

  await app.register(fastifyCookie, {
    secret: ctx.sessionSecret,
  });

  await app.register(fastifyCors, {
    // Reflect only same-site / private-LAN origins. `origin: true` would echo
    // any caller, and this API authenticates with a cookie, so that is a CSRF
    // surface rather than a convenience.
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  });

  await app.register(fastifyWebsocket);

  const staticDir =
    options.staticDistDir ?? path.resolve('/opt/ai-town-os/apps/town-web/dist');
  if (options.serveStatic !== false && fs.existsSync(staticDir)) {
    await app.register(fastifyStatic, {
      root: staticDir,
      wildcard: false,
    });
  }

  registerAuthHook(app, ctx);
  registerAuthBootstrapRoutes(app, ctx);
  registerModelsVaultRoutes(app, ctx);
  registerImRoutes(app, ctx);
  registerAuditRoutes(app, ctx);
  registerZonesFoundryRoutes(app, ctx);
  registerAgentsChatRoutes(app, ctx);
  registerOperationsRoutes(app, ctx);
  registerStrategyRoutes(app, ctx);
  registerEdgePairingRoutes(app, ctx);
  registerKnowledgeBackupRoutes(app, ctx);
  ctx.wsHub.registerRoutes(app);

  app.addHook('onClose', async () => {
    ctx.wsHub.stop();
  });

  return app;
}
