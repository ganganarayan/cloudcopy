import type { FastifyInstance, FastifyReply } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { AppContext } from '../server.js';
import { providerAccounts } from '../../db/schema.js';
import { FilesError } from '../../services/files.service.js';

const ids = z.array(z.string().min(1)).min(1).max(1000);
const name = z.string().trim().min(1).max(250);
const allowDuplicates = z.boolean().default(false);

/** The file list in the database, changes to files, the trash, and the check before a transfer. */
export function registerFileRoutes(app: FastifyInstance, ctx: AppContext): void {
  async function owns(userId: string, accountIds: string[]): Promise<boolean> {
    const wanted = [...new Set(accountIds)];
    if (!wanted.every((id) => z.string().uuid().safeParse(id).success)) return false;
    const rows = await ctx.db
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .where(and(inArray(providerAccounts.id, wanted), eq(providerAccounts.userId, userId)));
    return rows.length === wanted.length;
  }
  const noAccount = (reply: FastifyReply) => reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });

  async function answer(reply: FastifyReply, work: () => Promise<unknown>) {
    try {
      return (await work()) ?? { ok: true };
    } catch (err) {
      const e = err as Error;
      if (e instanceof FilesError) {
        return reply.status(e.statusCode).send({ statusCode: e.statusCode, error: 'FilesError', message: e.message, duplicates: e.duplicates });
      }
      ctx.log.warn('api', 'file operation failed', { err: e.message });
      return reply.status(502).send({ statusCode: 502, error: 'ProviderError', message: e.message });
    }
  }

  // The app asks with ?open=1 when it is opened: old lists are then brought up to date.
  app.get('/index', async (req) => {
    if ((req.query as { open?: string }).open) await ctx.index.refreshOld(req.user.id);
    return { accounts: await ctx.index.status(req.user.id) };
  });

  app.post('/accounts/:id/sync', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await owns(req.user.id, [id]))) return noAccount(reply);
    void ctx.index.sync(id, { reload: true }).catch(() => {}); // shown as progress
    return { ok: true };
  });

  const operation = <T extends z.ZodTypeAny>(path: string, body: T, work: (accountId: string, userId: string, b: z.output<T>) => Promise<unknown>) =>
    app.post(`/accounts/:id/${path}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = body.parse(req.body) as z.output<T>;
      if (!(await owns(req.user.id, [id]))) return noAccount(reply);
      return answer(reply, () => work(id, req.user.id, b));
    });

  operation('folders', z.object({ parentId: z.string().min(1), name, allowDuplicates }), (id, _user, b) =>
    ctx.files.createFolder(id, b.parentId, b.name, b.allowDuplicates),
  );
  operation('rename', z.object({ nodeId: z.string().min(1), name, allowDuplicates }), (id, _user, b) =>
    ctx.files.rename(id, b.nodeId, b.name, b.allowDuplicates),
  );
  operation('move', z.object({ ids, toId: z.string().min(1), allowDuplicates }), (id, _user, b) => ctx.files.move(id, b.ids, b.toId, b.allowDuplicates));
  operation('trash', z.object({ ids }), (id, user, b) => ctx.files.trash(id, user, b.ids));

  app.get('/trash', async (req) => ({
    items: (await ctx.files.listTrash(req.user.id)).map((t) => ({
      id: t.id,
      accountId: t.accountId,
      name: t.name,
      path: t.path,
      isFolder: t.isFolder,
      size: t.sizeBytes,
      files: t.fileCount,
      deletedAt: t.deletedAt,
      purgeAt: t.purgeAt,
    })),
  }));

  app.post('/trash/:id/restore', async (req, reply) => {
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    return answer(reply, () => ctx.files.restore(req.user.id, id));
  });

  app.post('/jobs/check', async (req, reply) => {
    const b = z
      .object({ sourceAccountId: z.string(), destAccountId: z.string(), ids, destFolderId: z.string().min(1) })
      .parse(req.body);
    if (!(await owns(req.user.id, [b.sourceAccountId, b.destAccountId]))) return noAccount(reply);
    return answer(reply, async () => ({
      duplicates: await ctx.files.findDuplicates(b.sourceAccountId, b.destAccountId, b.ids, b.destFolderId),
    }));
  });
}
