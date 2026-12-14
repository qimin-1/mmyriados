import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuthHook } from './auth-hook.js';
import { REDACT_PATHS, serializeRequest } from './services/log-redaction.js';
import type { TownServerContext } from './context.js';
import { registerAgentsChatRoutes } from './routes/agents-chat.routes.js';
import { registerAuthBootstrapRoutes } from './routes/auth-bootstrap.routes.js';
import { registerKnowledgeBackupRoutes } from './routes/knowledge-backup.routes.js';
import { registerModelsVaultRoutes } from './routes/models-vault.routes.js';
import { registerImRoutes } from './routes/im.routes.js';
import { registerAuditRoutes } from './routes/audit.routes.js';
import { registerSessionAdminRoutes } from './routes/session-admin.routes.js';
import { registerEdgePairingRoutes } from './routes/edge-pairing.routes.js';
import { registerStrategyRoutes } from './routes/strategy.routes.js';
import { registerOperationsRoutes } from './routes/operations.routes.js';
import { registerZonesFoundryRoutes } from './routes/zones-foundry.routes.js';
import { registerWorldRoutes } from './routes/world.routes.js';
import { registerHomeAssistantRoutes } from './routes/home-assistant.routes.js';
import { registerCampaignRoutes } from './routes/campaign.routes.js';
import { rewriteApiVersionUrl } from './services/api-version-alias.js';
import { registerIntakeRoutes } from './routes/intake.routes.js';
import { registerBlackboardRoutes } from './routes/blackboard.routes.js';
import { registerInspectRoutes } from './routes/inspect.routes.js';

export interface BuildTownAppOptions {
  readonly serveStatic?: boolean;
  readonly staticDistDir?: string;
  readonly logger?: boolean;
}

/**
 * Which hops may be believed when deriving the client address.
 *
 * The town server only ever sits behind loopback proxies: nginx on the same
 * host, or `frpc` running locally and forwarding for the public relay. So the
 * TCP peer is always 127.0.0.1 and the real client address arrives in
 * `X-Forwarded-For`.
 *
 * Fastify is told to trust *only* that loopback hop. With this setting
 * `request.ip` resolves to the right-most address that was not added by a
 * trusted proxy — an address the client cannot forge, because each proxy
 * appends rather than replaces. Trusting the whole chain instead would hand
 * `request.ip` to the left-most `X-Forwarded-For` entry, which is caller
 * supplied, and every rate limit keyed on it could be bypassed by rotating a
 * fake value per attempt.
 */
const TRUSTED_PROXY_HOPS = '127.0.0.1';

/**
 * Whether the session cookie should carry the `Secure` attribute.
 *
 * Derived from the request rather than from `NODE_ENV`: the same build is
 * served over HTTPS on the public domain and over plain HTTP on the LAN, and a
 * cookie marked Secure is silently dropped on the latter. An explicit
 * `TOWN_COOKIE_SECURE` wins when set, so an operator can pin the behaviour.
 *
 * The implementation lives in `services/cookie-policy.ts` because both this
 * module and the auth routes need it, and importing it from here would create a
 * cycle.
 */
export { sessionCookieSecure } from './services/cookie-policy.js';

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
  /*
   * The request logger redacts the `req` object itself, not just headers.
   *
   * `/ws/town?ticket=wst_…` and the pairing routes carry a credential in the query
   * string, and Fastify logged the URL verbatim — a live socket ticket printed in clear
   * on every connect. Pino's `redact` paths can delete `req.url` but cannot rewrite a
   * value inside it, and losing the URL would remove the only useful part of the line,
   * so the serializer does the replacement.
   */
  const loggerOptions =
    options.logger === true
      ? { serializers: { req: serializeRequest }, redact: REDACT_PATHS }
      : options.logger ?? false;
  const app = Fastify({
    logger: loggerOptions,
    bodyLimit: 32 * 1024 * 1024,
    // See TRUSTED_PROXY_HOPS: only the local reverse proxy may be believed.
    trustProxy: TRUSTED_PROXY_HOPS,
    /*
     * V7.2 §16 asks for `/api/v1/**`. The handlers live under `/api/**`; rewriting the
     * prefix before routing gives the versioned contract one source of truth instead
     * of a second copy of thirteen route files. The unversioned path stays as the
     * compatibility period the spec allows.
     */
    rewriteUrl: (request) => rewriteApiVersionUrl(request.url ?? '/'),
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

  // Resolved from the working directory so a clone anywhere serves its own build;
  // `TOWN_WEB_DIST` covers a deployment that stages the bundle elsewhere.
  const staticDir = path.resolve(
    options.staticDistDir ?? process.env['TOWN_WEB_DIST'] ?? 'apps/town-web/dist',
  );
  if (options.serveStatic !== false && fs.existsSync(staticDir)) {
    await app.register(fastifyStatic, {
      root: staticDir,
      wildcard: false,
    });
  }

  /*
   * The 星湾 (v7.2) UI, mounted beside the existing bundle.
   *
   * The root stays the existing app: it holds the secure login page, and it remains
   * the rollback entry if the new UI has to be taken out. The new UI is served under
   * `/town/` — a prefix rather than a second document root, so the two bundles never
   * fight over `/assets/*`. Its own asset URLs are relative (`base: './'`), which is
   * what makes one build work under any prefix.
   *
   * `decorateReply: false`: the root registration above already provided
   * `reply.sendFile`, and Fastify refuses to decorate twice.
   */
  const townUiDist = path.resolve(
    process.env['TOWN_WEB_TOWN_DIST'] ?? 'apps/town-web-v72/dist',
  );
  if (options.serveStatic !== false && fs.existsSync(townUiDist)) {
    await app.register(fastifyStatic, {
      root: townUiDist,
      prefix: '/town/',
      /*
       * wildcard stays on for this bundle: a rebuild writes a new hashed asset name,
       * and wildcard:false builds the route table at startup — the fresh bundle was
       * then served by an index.html that referenced a file the route table never had
       * (measured: new build -> 404 on its own asset until restart).
       */
      decorateReply: false,
    });
    // `/town` without the slash would otherwise fall through to a 404.
    app.get('/town', async (_request, reply) => reply.redirect('/town/'));
  }

  registerAuthHook(app, ctx);
  registerAuthBootstrapRoutes(app, ctx);
  registerModelsVaultRoutes(app, ctx);
  registerImRoutes(app, ctx);
  registerAuditRoutes(app, ctx);
  registerSessionAdminRoutes(app, ctx);
  registerZonesFoundryRoutes(app, ctx);
  registerAgentsChatRoutes(app, ctx);
  registerOperationsRoutes(app, ctx);
  registerStrategyRoutes(app, ctx);
  registerCampaignRoutes(app, ctx);
  registerIntakeRoutes(app, ctx);
  registerBlackboardRoutes(app, ctx);
  registerInspectRoutes(app, ctx);
  registerEdgePairingRoutes(app, ctx);
  registerKnowledgeBackupRoutes(app, ctx);
  registerWorldRoutes(app, ctx);
  registerHomeAssistantRoutes(app, ctx, ctx.homeAssistant);
  ctx.wsHub.registerRoutes(app);

  app.addHook('onClose', async () => {
    ctx.wsHub.stop();
  });

  return app;
}
