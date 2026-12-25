import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TrafficGuard } from '../../services/traffic-guard.service.js';
import { RUN_CHOICES, TransferServers } from '../../services/transfer-servers.service.js';
import type { AppContext } from '../server.js';

const choice = z.object({ kind: z.enum(RUN_CHOICES) });

/** Which machine carries the transfers. The app and its address stay the same. */
export function registerServerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const servers = new TransferServers(ctx.db, ctx.engine.carriesTransfers, ctx.wake, ctx.cloudflare);
  const list = async (userId: string) => ({
    selected: await servers.selected(userId),
    servers: await servers.list(),
    /** Where "Google, Oracle and Cloudflare, by file size" divides a transfer. */
    bands: ctx.settings.bands(),
    /** Cloudflare refused at its own limit: the route goes on at this time, null when it is not stopped. */
    cloudflareStoppedUntil: (await ctx.cloudflare.stopped())?.until ?? null,
    /** Hostinger used its traffic of this month: its transfers go to Google Cloud. */
    trafficReached: (await new TrafficGuard(ctx.db).view()).reached,
  });

  app.get('/servers', (req) => list(req.user.id));

  app.put('/servers/selected', async (req, reply) => {
    const b = choice.safeParse(req.body);
    if (!b.success) return reply.status(400).send({ statusCode: 400, error: 'BadRequest', message: 'Choose one of the transfer servers' });
    await servers.select(req.user.id, b.data.kind);
    return list(req.user.id);
  });
}
