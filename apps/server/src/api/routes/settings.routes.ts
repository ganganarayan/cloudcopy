import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { providerAccounts } from '../../db/schema.js';
import { transferOptionsSchema } from '../../engine/options.js';
import type { AppContext } from '../server.js';
import { MAX_DAILY_CAP_GB } from '../../services/settings.service.js';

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
      wake: admin ? { google: await ctx.wake.view('google') } : null,
      cloudflare: admin ? await ctx.cloudflare.view() : null,
      bands: settings.bands(),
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

  // Where the Google Cloud machine is, and a key that may turn it on.
  app.put('/settings/wake/google', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        project: z.string().trim().max(100).optional(),
        zone: z.string().trim().regex(/^[a-z0-9-]{1,63}$/),
        instance: z.string().trim().regex(/^[a-z0-9-]{1,63}$/),
        /** Left out to keep the saved one. */
        key: z.string().trim().max(10_000).optional(),
      })
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'Enter the zone and machine name as Google Cloud shows them, for example us-central1-a');
    try {
      const { view, status } = await ctx.wake.save('google', { ...b.data, key: b.data.key || undefined }, req.user.id);
      return { wake: view, status };
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
  });

  // The Cloudflare Worker that carries MEGA to Drive transfers on the Cloudflare route.
  app.put('/settings/cloudflare', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        url: z.string().trim().max(300),
        /** Left out to keep the saved one. */
        secret: z.string().trim().max(500).optional(),
        plan: z.enum(['free', 'paid']).default('free'),
      })
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'Enter the Worker address and its secret');
    try {
      const { view, message } = await ctx.cloudflare.save({ url: b.data.url, secret: b.data.secret || undefined, plan: b.data.plan }, req.user.id);
      ctx.log.info('system', 'Cloudflare route saved', { by: req.user.id });
      return { cloudflare: view, status: message };
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
  });

  // Where "All three, by file size" divides a transfer between Cloudflare, Oracle and Google.
  app.put('/settings/bands', superAdminOnly, async (req, reply) => {
    const b = z
      .object({ smallMb: z.number().min(1).max(100_000), bigMb: z.number().min(1).max(1_000_000) })
      .refine((v) => v.bigMb > v.smallMb)
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'Enter the sizes in MB, with the big-file limit above the small-file limit');
    await settings.saveBands(b.data, req.user.id);
    ctx.engine.settingsChanged(); // the transfer servers read them again at once
    return { bands: settings.bands() };
  });

  app.put('/settings/limits', superAdminOnly, async (req, reply) => {
    const allowed = settings.limits().maxFilesAllowed;
    const b = z
      .object({ maxFiles: z.number().int().min(1).max(allowed), dailyCapGb: z.number().min(1).max(MAX_DAILY_CAP_GB) })
      .safeParse(req.body);
    if (!b.success) return bad(reply, `Choose 1 to ${allowed} files at once, and a daily limit of 1 to ${MAX_DAILY_CAP_GB} GB`);
    await settings.saveLimits(b.data, req.user.id);
    ctx.engine.settingsChanged();
    return { limits: settings.limits() };
  });
}
