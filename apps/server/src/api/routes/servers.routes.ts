import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { settings } from '../../db/schema.js';
import type { AppContext } from '../server.js';

/** Clouds a transfer can run on. Each runs its own copy of the app and its own database. */
const SERVERS = [
  { kind: 'google', label: 'Google Cloud' },
  { kind: 'oracle', label: 'Oracle Cloud' },
] as const;
type ServerKind = (typeof SERVERS)[number]['kind'];

const SETTING = 'transfer.servers';

const params = z.object({ kind: z.enum(['google', 'oracle']) });
/** Only a bare HTTPS origin: the browser is sent here when the user switches server. */
const body = z.object({
  url: z
    .string()
    .trim()
    .refine((v) => URL.canParse(v) && new URL(v).protocol === 'https:' && !new URL(v).username)
    .transform((v) => new URL(v).origin),
});

/** Which cloud this machine belongs to, from the BIOS strings the cloud sets. */
export function detectServer(read: (file: string) => string = readDmi): ServerKind | null {
  const dmi = ['sys_vendor', 'product_name', 'chassis_asset_tag'].map(read).join(' ');
  if (/google/i.test(dmi)) return 'google';
  if (/oraclecloud/i.test(dmi)) return 'oracle';
  return null;
}

function readDmi(file: string): string {
  try {
    return readFileSync(`/sys/class/dmi/id/${file}`, 'utf8');
  } catch {
    return '';
  }
}

export function registerServerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const current = detectServer();

  const savedUrls = async (): Promise<Partial<Record<ServerKind, string>>> => {
    const [row] = await ctx.db.select({ value: settings.value }).from(settings).where(eq(settings.key, SETTING));
    return (row?.value ?? {}) as Partial<Record<ServerKind, string>>;
  };
  const list = async () => {
    const urls = await savedUrls();
    return {
      current,
      servers: SERVERS.map((s) => ({
        ...s,
        url: (s.kind === current ? ctx.config.PUBLIC_URL : undefined) ?? urls[s.kind] ?? null,
      })),
    };
  };

  app.get('/servers', list);

  app.put('/servers/:kind', async (req, reply) => {
    if (req.user.role !== 'super_admin') {
      return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Only the super admin can change server addresses' });
    }
    const p = params.safeParse(req.params);
    const b = body.safeParse(req.body);
    if (!p.success || !b.success) {
      return reply.status(400).send({ statusCode: 400, error: 'BadRequest', message: 'Enter the full address, starting with https://' });
    }
    const value = { ...(await savedUrls()), [p.data.kind]: b.data.url };
    const changed = { value, updatedAt: new Date(), updatedBy: req.user.id };
    await ctx.db
      .insert(settings)
      .values({ key: SETTING, ...changed })
      .onConflictDoUpdate({ target: settings.key, set: changed });
    return list();
  });
}
