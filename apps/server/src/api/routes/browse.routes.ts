import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../server.js';
import { providerAccounts } from '../../db/schema.js';
import type { AccountRow } from '../../providers/registry.js';

const collator = new Intl.Collator('en', { numeric: true });
const byName = (a: { name: string }, b: { name: string }) => collator.compare(a.name, b.name);

export function registerBrowseRoutes(app: FastifyInstance, ctx: AppContext): void {
  async function accountRow(userId: string, id: string): Promise<AccountRow | null> {
    const rows = await ctx.db
      .select({ id: providerAccounts.id, providerId: providerAccounts.providerId, authBlob: providerAccounts.authBlob })
      .from(providerAccounts)
      .where(and(eq(providerAccounts.id, id), eq(providerAccounts.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  }

  // Combined folders + files listing for the dual-pane browser.
  app.get('/accounts/:id/browse', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { parentId } = req.query as { parentId?: string };
    const account = await accountRow(req.user.id, id);
    if (!account) return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });
    try {
      const root = await ctx.index.rootOf(id);
      const folder = root ? await ctx.index.node(id, parentId ?? root) : null;
      if (folder) {
        const all = (await ctx.index.children(id, folder.id)).sort(byName);
        return {
          folders: all.filter((n) => n.isFolder).map(({ id, name, size, files, hasSubfolders }) => ({ id, name, isFolder: true, size, files, hasSubfolders })),
          files: all.filter((n) => !n.isFolder).map(({ id, name, size, unavailable }) => ({ id, name, size, isFolder: false, unavailable })),
        };
      }
      // No list yet, or a folder that is not in it: ask the cloud itself.
      const provider = await ctx.engine.getRegistry().connect(account);
      const [folders, files] = await Promise.all([
        provider.listFolders(parentId ?? null),
        provider.listFiles(parentId ?? null),
      ]);
      const parents = await provider.withSubfolders?.(folders.map((f) => f.id)).catch(() => undefined);
      return {
        folders: folders.sort(byName).map((f) => ({
          id: f.id,
          name: f.name,
          isFolder: true,
          size: provider.folderSize?.(f.id),
          hasSubfolders: parents ? parents.has(f.id) : true,
        })),
        files: files.sort(byName).map((f) => ({ id: f.id, name: f.name, size: f.size, isFolder: false, unavailable: f.unavailable })),
      };
    } catch (err) {
      ctx.engine.getRegistry().invalidate(id);
      return reply.status(502).send({ statusCode: 502, error: 'ProviderError', message: (err as Error).message });
    }
  });

  // Find folders anywhere in the account by name — reaches Drive "Computers"
  // roots and other folders not under the browsable root.
  app.get('/accounts/:id/search', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { q } = req.query as { q?: string };
    const account = await accountRow(req.user.id, id);
    if (!account) return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });
    if (!q || q.trim().length < 1) return { folders: [] };
    try {
      if (await ctx.index.rootOf(id)) {
        return { folders: (await ctx.index.searchFolders(id, q.trim())).map((f) => ({ ...f, isFolder: true })) };
      }
      const provider = await ctx.engine.getRegistry().connect(account);
      const folders = provider.searchFolders ? await provider.searchFolders(q.trim()) : [];
      return { folders: folders.map((f) => ({ id: f.id, name: f.name, isFolder: true })) };
    } catch (err) {
      return reply.status(502).send({ statusCode: 502, error: 'ProviderError', message: (err as Error).message });
    }
  });

  // The folders from the top of the account down to this one, so a folder that was
  // searched for or pasted as a link still has an "up".
  app.get('/accounts/:id/path', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { folderId } = req.query as { folderId?: string };
    const account = await accountRow(req.user.id, id);
    if (!account) return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });
    if (!folderId) return reply.status(400).send({ statusCode: 400, error: 'BadRequest', message: 'folderId required' });
    try {
      const top = await ctx.index.rootOf(id);
      if (top && (await ctx.index.node(id, folderId))?.isFolder) {
        return { path: (await ctx.index.lineage(id, folderId)).filter((n) => n.id !== top) };
      }
      const provider = await ctx.engine.getRegistry().connect(account);
      const [root, folder] = await Promise.all([provider.getMetadata('root'), provider.getMetadata(folderId)]);
      if (!folder.isFolder) return reply.status(400).send({ statusCode: 400, error: 'BadRequest', message: 'This link is not a folder' });
      const path: { id: string; name: string }[] = [];
      let at: typeof folder | null = folder;
      while (at && at.id !== root.id && path.length < 100) {
        path.unshift({ id: at.id, name: at.name });
        // The folder above may not be shared with this account: then the path starts here.
        at = at.parentId ? await provider.getMetadata(at.parentId).catch(() => null) : null;
      }
      return { path };
    } catch (err) {
      return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: (err as Error).message });
    }
  });

  app.get('/accounts/:id/quota', async (req, reply) => {
    const { id } = req.params as { id: string };
    const account = await accountRow(req.user.id, id);
    if (!account) return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });
    const provider = await ctx.engine.getRegistry().connect(account);
    return provider.quota();
  });
}
