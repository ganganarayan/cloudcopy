import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { providerAccounts } from '../../db/schema.js';
import { transferOptionsSchema } from '../../engine/options.js';
import type { AppContext } from '../server.js';

const googleBody = z.object({
  clientId: z.string().trim().regex(/^[\w-]+\.apps\.googleusercontent\.com$/),
  /** Left out to keep the saved one. */
  clientSecret: z.string().trim().regex(/^[\w-]{10,200}$/).optional(),
});

export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { settings } = ctx;
  const bad = (reply: FastifyReply, message: string) => reply.status(400).send({ statusCode: 400, error: 'BadRequest', message });
  const superAdminOnly = {
    preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.user.role !== 'super_admin') {
        return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Only the super admin can change this' });
      }
    },
  };

  app.get('/settings', async (req) => {
    const admin = req.user.role === 'super_admin';
    return {
      transferDefaults: await settings.transferDefaults(req.user.id),
      google: admin ? settings.google() : null,
      limits: admin ? settings.limits() : null,
    };
  });

  app.put('/settings/transfer-defaults', async (req, reply) => {
    const b = transferOptionsSchema.safeParse(req.body);
    if (!b.success) return bad(reply, 'These transfer options are not valid');
    await settings.saveTransferDefaults(req.user.id, b.data);
    return { transferDefaults: await settings.transferDefaults(req.user.id) };
  });

  app.put('/settings/google', superAdminOnly, async (req, reply) => {
    const b = googleBody.safeParse(req.body);
    if (!b.success) {
      const field = b.error.issues[0]?.path[0];
      return bad(
        reply,
        field === 'clientSecret'
          ? 'That client secret does not look right. Copy the whole value from Google.'
          : 'The client ID must end with .apps.googleusercontent.com',
      );
    }
    if (!(await settings.saveGoogle(b.data.clientId, b.data.clientSecret, req.user.id))) {
      return bad(reply, 'Enter the client secret that belongs to this client ID');
    }
    // Connected Drives hold on to the old keys for a while. Let them pick up the new ones.
    const drives = await ctx.db.select({ id: providerAccounts.id }).from(providerAccounts).where(eq(providerAccounts.providerId, 'gdrive'));
    for (const d of drives) ctx.engine.getRegistry().invalidate(d.id);
    ctx.engine.settingsChanged();
    ctx.log.info('auth', 'Google client settings saved', { by: req.user.id });
    return { google: settings.google(), check: await settings.checkGoogle() };
  });

  app.put('/settings/limits', superAdminOnly, async (req, reply) => {
    const allowed = settings.limits().maxFilesAllowed;
    const b = z
      .object({ maxFiles: z.number().int().min(1).max(allowed), dailyCapGb: z.number().min(1).max(750) })
      .safeParse(req.body);
    if (!b.success) return bad(reply, `Choose 1 to ${allowed} files at once, and a daily limit of 1 to 750 GB`);
    await settings.saveLimits(b.data, req.user.id);
    ctx.engine.settingsChanged();
    return { limits: settings.limits() };
  });
}
