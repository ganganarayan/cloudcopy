import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { providerAccounts } from '../../db/schema.js';
import { transferOptionsSchema } from '../../engine/options.js';
import type { AppContext } from '../server.js';
import { MAX_TRAFFIC_LIMIT_GB, TrafficGuard } from '../../services/traffic-guard.service.js';
import { MAX_DAILY_CAP_GB } from '../../services/settings.service.js';
import { KEY_IDS, KeysService } from '../../services/keys.service.js';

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

  const traffic = new TrafficGuard(ctx.db);
  const keys = new KeysService(ctx.config, ctx.db);

  /** Connected Drives hold on to the old Google keys for a while. Let them pick up the new ones. */
  const googleChanged = async () => {
    const drives = await ctx.db.select({ id: providerAccounts.id }).from(providerAccounts).where(eq(providerAccounts.providerId, 'gdrive'));
    for (const d of drives) ctx.engine.getRegistry().invalidate(d.id);
    ctx.engine.settingsChanged();
  };

  app.get('/settings', async (req) => {
    const admin = req.user.role === 'super_admin';
    return {
      transferDefaults: await settings.transferDefaults(req.user.id),
      google: admin ? settings.google() : null,
      limits: admin ? settings.limits() : null,
      wake: admin ? { google: await ctx.wake.view('google') } : null,
      cloudflare: admin ? await ctx.cloudflare.view() : null,
      billing: admin ? await ctx.billing.view() : null,
      bands: settings.bands(),
      traffic: admin ? await traffic.view() : null,
      mail: admin ? await ctx.mail.view() : null,
      canSetMail: admin,
      keys: admin ? await keys.list() : [],
    };
  });

  // View, copy, enable or disable, and delete a saved key. Only reveal answers with the key itself.
  app.post('/settings/keys/:id/:step', superAdminOnly, async (req, reply) => {
    const p = z.object({ id: z.enum(KEY_IDS), step: z.enum(['reveal', 'enable', 'disable', 'delete']) }).safeParse(req.params);
    if (!p.success) return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'Unknown key' });
    const { id, step } = p.data;
    const done = await keys.act(id, step, req.user.id);
    if (!done) return bad(reply, 'This key is not saved any more, or it cannot be read. Reload the page.');
    if (step !== 'reveal') {
      if (id === 'google') {
        await settings.load();
        await googleChanged();
      }
      if (id === 'cloudflare') ctx.cloudflare.changed();
      if (id === 'wake' || id === 'billing-google') void ctx.billing.refresh('google');
      if (id === 'billing-oracle') void ctx.billing.refresh('oracle');
      if (id === 'billing-cloudflare') void ctx.billing.refresh('cloudflare');
    }
    ctx.log.info('system', `saved key: ${step}`, { key: id, by: req.user.id });
    return reply.header('cache-control', 'no-store').send(done);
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
    await googleChanged();
    ctx.log.info('auth', 'Google client settings saved', { by: req.user.id });
    return { google: settings.google(), check: await settings.checkGoogle() };
  });

  // The SMTP login that emails codes for a forgotten password. Tested with a real email before it is saved.
  app.put('/settings/mail', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        host: z.string().trim().regex(/^[\w.-]{3,253}$/),
        port: z.number().int().min(1).max(65_535),
        user: z.string().trim().min(1).max(200),
        from: z.string().trim().min(3).max(300),
        /** Left out to keep the saved one. */
        pass: z.string().trim().min(1).max(2000).optional(),
        testTo: z.string().trim().email(),
      })
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'Enter the SMTP host, port, username, From address and an address for the test email');
    try {
      const mail = await ctx.mail.save(b.data, req.user.id);
      ctx.log.info('system', 'email settings saved', { by: req.user.id });
      return { mail };
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
  });
  app.delete('/settings/mail', superAdminOnly, async (req) => {
    await ctx.mail.remove();
    ctx.log.info('system', 'email settings removed', { by: req.user.id });
    return { mail: null };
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

  // Where each route's bill is read: Google's BigQuery billing export, Oracle's Usage API, Cloudflare's billing.
  const billed = async (reply: FastifyReply, save: () => Promise<unknown>) => {
    try {
      const bill = await save();
      return { billing: await ctx.billing.view(), bill };
    } catch (err) {
      return bad(reply, (err as Error).message);
    }
  };

  app.put('/settings/billing/google', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        table: z.string().trim().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
        project: z.string().trim().regex(/^[a-z][a-z0-9-]{4,62}$/),
        /** Left out to keep the saved one. */
        key: z.string().trim().max(10_000).optional(),
        /** Go back to the Google Cloud machine's key. */
        useWakeKey: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'Enter the table as project.dataset.table and the project ID as Google Cloud shows them');
    return billed(reply, () => ctx.billing.saveGoogle({ ...b.data, key: b.data.key || undefined }, req.user.id));
  });

  app.put('/settings/billing/oracle', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        tenancy: z.string().trim().regex(/^ocid1\.tenancy\.[\w.-]+$/),
        user: z.string().trim().regex(/^ocid1\.user\.[\w.-]+$/),
        fingerprint: z.string().trim().regex(/^([0-9a-f]{2}:){15}[0-9a-f]{2}$/i),
        region: z.string().trim().regex(/^[a-z]{2}-[a-z]+-\d$/),
        /** Left out to keep the saved one. */
        key: z.string().trim().max(10_000).optional(),
      })
      .safeParse(req.body);
    if (!b.success) {
      const field = String(b.error.issues[0]?.path[0] ?? '');
      const why: Record<string, string> = {
        tenancy: 'The tenancy OCID starts with ocid1.tenancy.',
        user: 'The user OCID starts with ocid1.user.',
        fingerprint: 'The fingerprint is 16 pairs like 12:34:ab:...',
        region: 'The region looks like ap-mumbai-1',
      };
      return bad(reply, why[field] ?? 'These Oracle Cloud details are not valid');
    }
    return billed(reply, () => ctx.billing.saveOracle({ ...b.data, key: b.data.key || undefined }, req.user.id));
  });

  app.put('/settings/billing/cloudflare', superAdminOnly, async (req, reply) => {
    const b = z
      .object({
        accountId: z.string().trim().regex(/^[0-9a-f]{32}$/),
        /** Left out to keep the saved one. */
        token: z.string().trim().regex(/^[\w-]{20,200}$/).optional(),
      })
      .safeParse(req.body);
    if (!b.success) return bad(reply, 'The account ID is 32 letters and digits; paste the whole API token');
    return billed(reply, () => ctx.billing.saveCloudflare({ accountId: b.data.accountId, token: b.data.token || undefined }, req.user.id));
  });

  // Where "Google, Oracle and Cloudflare, by file size" divides a transfer between Cloudflare, Oracle and Google.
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

  // How much of the Hostinger server's monthly traffic its transfer route may use.
  app.put('/settings/traffic', superAdminOnly, async (req, reply) => {
    const b = z.object({ limitGb: z.number().min(1).max(MAX_TRAFFIC_LIMIT_GB) }).safeParse(req.body);
    if (!b.success) return bad(reply, `Enter a monthly limit of 1 to ${MAX_TRAFFIC_LIMIT_GB} GB`);
    await traffic.saveLimit(b.data.limitGb, req.user.id);
    return { traffic: await traffic.view() };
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
