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
import { registerEdgePairingRoutes } from './routes/edge-pairing.routes.js';
import { registerStrategyRoutes } from './routes/strategy.routes.js';
import { registerOperationsRoutes } from './routes/operations.routes.js';
import { registerZonesFoundryRoutes } from './routes/zones-foundry.routes.js';

export interface BuildTownAppOptions {
  readonly serveStatic?: boolean;
  readonly staticDistDir?: string;
  readonly logger?: boolean;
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
    origin: true,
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
