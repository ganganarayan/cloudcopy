import Fastify, { type FastifyError } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import { readBuild } from '../build-info.js';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import type { LogService } from '../services/log.service.js';
import type { EventService } from '../services/event.service.js';
import type { FlagsService } from '../services/flags.service.js';
import type { ProviderAccountService } from '../services/provider-account.service.js';
import type { SettingsService } from '../services/settings.service.js';
import type { MailService } from '../services/mail.service.js';
import type { Metrics } from '../observability/metrics.js';
import type { TransferEngine } from '../engine/engine.js';
import type { ProgressBus } from '../realtime/bus.js';
import type { AuthService, AuthUser } from '../services/auth.service.js';
import { registerAuth } from './routes/auth.routes.js';
import { registerAccountRoutes } from './routes/accounts.routes.js';
import { registerBrowseRoutes } from './routes/browse.routes.js';
import { registerJobRoutes } from './routes/jobs.routes.js';
import { registerWsRoutes } from './routes/ws.routes.js';
import { registerUserRoutes } from './routes/users.routes.js';
import { registerSettingsRoutes } from './routes/settings.routes.js';
import { registerFileRoutes } from './routes/files.routes.js';
import type { FileIndex } from '../services/file-index.service.js';
import type { FilesService } from '../services/files.service.js';
import { registerServerRoutes } from './routes/servers.routes.js';
import { registerMcpRoutes, registerMcpSettingsRoutes } from './routes/mcp.routes.js';
import { McpOAuth } from '../mcp/oauth.js';
import type { ServerWake } from '../services/server-wake.service.js';
import type { CloudflareRoute } from '../services/cloudflare.service.js';
import type { BillingService } from '../services/billing.service.js';

export interface AppContext {
  config: AppConfig;
  db: Db;
  log: LogService;
  events: EventService;
  flags: FlagsService;
  metrics: Metrics;
  accounts: ProviderAccountService;
  engine: TransferEngine;
  bus: ProgressBus;
  auth: AuthService;
  settings: SettingsService;
  mail: MailService;
  index: FileIndex;
  files: FilesService;
  wake: ServerWake;
  cloudflare: CloudflareRoute;
  billing: BillingService;
  /** Starts carrying out Cloudflare transfers in this process when there are any. */
  cloudflareRunner?: { ensure(): void; now(): void };
  /** Called on every request: the app is in use. */
  onUse?: () => void;
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    /** The signed-in user. Set on every /api/v1 route except /auth. */
    user: AuthUser;
  }
}

const startedAt = Date.now();

export async function buildServer(ctx: AppContext) {
  const app = Fastify({
    loggerInstance: ctx.log.pino.child({ category: 'api' }),
    disableRequestLogging: ctx.config.NODE_ENV === 'production',
    // One proxy (Railway edge or Caddy) sits in front; trust only the address it adds.
    trustProxy: 1,
  });

  app.decorate('ctx', ctx);
  if (ctx.onUse) app.addHook('onRequest', async () => ctx.onUse?.());

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Cloud Copy API',
        description: 'Cloud-to-cloud data movement platform',
        version: '0.1.0',
      },
      servers: ctx.config.PUBLIC_URL ? [{ url: ctx.config.PUBLIC_URL }] : [],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });
  await app.register(websocket);

  const oauth = new McpOAuth(ctx.config, ctx.db);
  await app.register(
    async (api) => {
      registerAuth(api, ctx); // first: it guards everything registered after it
      registerAccountRoutes(api, ctx);
      registerBrowseRoutes(api, ctx);
      registerJobRoutes(api, ctx);
      registerFileRoutes(api, ctx);
      registerWsRoutes(api, ctx);
      registerServerRoutes(api, ctx);
      registerUserRoutes(api, ctx);
      registerSettingsRoutes(api, ctx);
      registerMcpSettingsRoutes(api, oauth);
    },
    { prefix: '/api/v1' },
  );
  // Outside /api/v1: AI apps look for these at fixed addresses and bring their own token.
  await app.register(async (mcp) => registerMcpRoutes(mcp, ctx, oauth));

  app.get(
    '/healthz',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              version: { type: 'string' },
              uptimeSec: { type: 'number' },
            },
          },
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      version: '0.1.0',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    }),
  );

  // Which commit is live, to check a deploy against the pushed SHA.
  const build = readBuild();
  app.get('/api/version', async () => build);

  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', ctx.metrics.registry.contentType);
    return ctx.metrics.registry.metrics();
  });

  // Serve the built web app (SPA) when present. In dev the Vite server proxies
  // /api instead, so a missing dist is fine.
  const { existsSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));
  const webDist = [join(process.cwd(), 'apps/web/dist'), join(here, '../../../web/dist')].find((p) => existsSync(p));
  if (webDist) {
    const staticPlugin = (await import('@fastify/static')).default;
    await app.register(staticPlugin, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/metrics') || req.url.startsWith('/healthz')) {
        return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'route not found' });
      }
      return reply.sendFile('index.html');
    });
    ctx.log.info('api', 'serving web build', { webDist });
  }

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const statusCode = err.statusCode ?? 500;
    if (statusCode >= 500) {
      ctx.log.error('api', 'unhandled request error', {
        err: err.message,
        stack: err.stack,
        url: req.url,
        method: req.method,
      });
    }
    reply.status(statusCode).send({
      statusCode,
      error: err.name ?? 'InternalServerError',
      message: statusCode >= 500 && ctx.config.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  });

  return app;
}
