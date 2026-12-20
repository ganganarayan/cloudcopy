import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { CloudObject, CloudProvider } from '@cloudcopy/provider-sdk';
import type { Db } from '../db/client.js';
import { accountIndex, cloudNodes, jobs, providerAccounts } from '../db/schema.js';
import type { AccountRow, IProviderRegistry } from '../providers/registry.js';
import { withRetry } from '../engine/retry.js';
import type { LogService } from './log.service.js';

/** What a scan has found so far. */
export interface ScanProgress {
  /** waiting: for the cloud to send its list. */
  phase: 'waiting' | 'listing' | 'finishing';
  files: number;
  folders: number;
  bytes: number;
  /** Storage in use according to the cloud, to show how far the scan is. */
  expectedBytes: number | null;
}

export interface IndexedNode {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  /** For a folder: everything in it. */
  size: number;
  files: number;
  modified?: Date;
  unavailable?: string;
}

export interface TreeFile {
  /** Below the folder, starting with "/". */
  path: string;
  size: number;
  modified?: Date;
}

/** A cloud that reports changes is cheap to ask; the others send their whole list again. */
const CHANGES_AGE_MS = 2 * 60_000;
const FULL_AGE_MS = 6 * 60 * 60_000;
/** Drive needs a moment before a finished transfer shows up in its changes. */
const AFTER_JOB_MS = 4000;
const BATCH = 2000;
/** Stops a damaged tree that contains itself. */
const MAX_DEPTH = 200;

/** PostgreSQL takes neither NUL nor half characters, and both turn up in file names. */
const clean = (s: string) => (s.replaceAll('\0', '') as string & { toWellFormed(): string }).toWellFormed();

/**
 * A copy of each account's file list in the database. Browsing, folder sizes and the
 * check for duplicates read this copy, so the clouds are not listed again every time.
 */
export class FileIndex {
  private readonly running = new Map<string, Promise<void>>();
  private readonly progress = new Map<string, ScanProgress>();

  constructor(
    private readonly db: Db,
    private readonly registry: IProviderRegistry,
    private readonly log: LogService,
  ) {}

  // ── keeping it up to date ─────────────────────────────────────────────────

  /** Accounts that have no list yet are scanned in the background, one after the other. */
  async start(): Promise<void> {
    const rows = await this.db
      .select({ id: providerAccounts.id })
      .from(providerAccounts)
      .leftJoin(accountIndex, eq(accountIndex.accountId, providerAccounts.id))
      .where(and(eq(providerAccounts.status, 'active'), isNull(accountIndex.finishedAt)));
    for (const { id } of rows) await this.sync(id).catch(() => {});
  }

  /** Waits for the scans that are running, so the process can end cleanly. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.running.values()]);
  }

  /** Bring old lists up to date, for a user who opens the app. Does not wait. */
  async refreshOld(userId: string): Promise<void> {
    for (const row of await this.status(userId)) {
      if (row.progress) continue;
      const age = row.finishedAt ? Date.now() - row.finishedAt.getTime() : Infinity;
      if (age < (row.hasChanges ? CHANGES_AGE_MS : FULL_AGE_MS)) continue;
      void this.sync(row.accountId, { reload: !row.hasChanges && row.finishedAt !== null }).catch(() => {});
    }
  }

  /** For a change to the files: not in the middle of a scan, which could then miss it. */
  async idle(accountId: string): Promise<void> {
    await this.running.get(accountId)?.catch(() => {});
  }

  async afterJob(jobId: string): Promise<void> {
    const [job] = await this.db.select({ from: jobs.sourceAccountId, to: jobs.destAccountId, options: jobs.options }).from(jobs).where(eq(jobs.id, jobId));
    if (!job) return;
    await new Promise((r) => setTimeout(r, AFTER_JOB_MS));
    const moved = (job.options as { operation?: string } | null)?.operation === 'move';
    for (const id of moved ? [job.to, job.from] : [job.to]) {
      await this.idle(id); // one that began earlier may have missed the new files
      await this.sync(id).catch(() => {});
    }
  }

  /** reload: have the cloud send its list again, where a connection keeps one (MEGA). */
  sync(accountId: string, opts: { reload?: boolean } = {}): Promise<void> {
    const already = this.running.get(accountId);
    if (already) return already;
    const work = this.run(accountId, opts.reload ?? false)
      .catch(async (err: Error) => {
        this.registry.invalidate(accountId);
        this.log.warn('system', 'file list not read', { accountId, err: err.message });
        // The account may have been removed meanwhile, and then there is nothing to note.
        await this.db
          .insert(accountIndex)
          .values({ accountId, error: err.message })
          .onConflictDoUpdate({ target: accountIndex.accountId, set: { error: err.message } })
          .catch(() => {});
        throw err;
      })
      .finally(() => {
        this.running.delete(accountId);
        this.progress.delete(accountId);
      });
    work.catch(() => {});
    this.running.set(accountId, work);
    return work;
  }

  private async run(accountId: string, reload: boolean): Promise<void> {
    const account = await this.account(accountId);
    if (!account) return;
    const [old] = await this.db.select().from(accountIndex).where(eq(accountIndex.accountId, accountId));
    if (old?.finishedAt && old.cursor) {
      const provider = await withRetry(() => this.registry.connect(account));
      if (provider.changes && (await this.applyChanges(accountId, provider, old.cursor, old.gen))) return;
    }

    const progress: ScanProgress = { phase: 'waiting', files: 0, folders: 0, bytes: 0, expectedBytes: null };
    this.progress.set(accountId, progress);
    if (reload) this.registry.invalidate(accountId);
    const provider = await withRetry(() => this.registry.connect(account));
    progress.expectedBytes = await provider.quota().then((q) => q.usedBytes, () => null);
    // Asked for first, so whatever changes during the scan is caught up with afterwards.
    const cursor = provider.startCursor ? await withRetry(() => provider.startCursor!()) : null;
    const root = await withRetry(() => provider.getMetadata('root'));
    const gen = (old?.gen ?? 0) + 1;
    await this.put(accountId, [{ ...root, parentId: undefined }], gen);
    progress.phase = 'listing';
    for await (const page of provider.listAll!()) {
      await this.put(accountId, page.filter((o) => o.id !== root.id), gen);
      for (const o of page) {
        if (o.isFolder) progress.folders++;
        else {
          progress.files++;
          progress.bytes += o.size;
        }
      }
    }
    progress.phase = 'finishing';
    await this.db.execute(sql`DELETE FROM cloud_nodes WHERE account_id = ${accountId} AND gen <> ${gen}`);
    const row = { rootId: root.id, cursor, gen, error: null };
    await this.db.insert(accountIndex).values({ accountId, ...row }).onConflictDoUpdate({ target: accountIndex.accountId, set: row });
    if (cursor) await this.applyChanges(accountId, provider, cursor, gen, true);
    else {
      await this.updateTotals(accountId);
      await this.finish(accountId, null);
    }
  }

  /** False when the cloud no longer knows the place where we stopped: then everything is listed again. */
  private async applyChanges(accountId: string, provider: CloudProvider, from: string, gen: number, afterScan = false): Promise<boolean> {
    let cursor = from;
    let touched = afterScan;
    for (;;) {
      const c = await withRetry(() => provider.changes!(cursor)).catch((err: { code?: string }) => {
        if (err.code === 'not_found' || err.code === 'session_expired' || err.code === 'unknown') return null;
        throw err;
      });
      if (!c) return false;
      const folders = c.changed.filter((o) => o.isFolder);
      const known = new Set(folders.length > 0 ? await this.existing(accountId, folders.map((o) => o.id)) : []);
      // First what moved, so that a folder taken out of a deleted one is not deleted with it.
      await this.put(accountId, c.changed, gen);
      for (const id of c.removed) await this.removeTree(accountId, id);
      // A folder back from the trash comes without a word about what is in it.
      for (const o of folders) if (!known.has(o.id)) await this.walk(accountId, provider, o, gen);
      touched ||= c.removed.length + c.changed.length > 0;
      cursor = c.cursor;
      if (!c.more) break;
    }
    if (touched) await this.updateTotals(accountId);
    await this.finish(accountId, cursor);
    return true;
  }

  private async finish(accountId: string, cursor: string | null): Promise<void> {
    await this.db.update(accountIndex).set({ cursor, finishedAt: new Date(), error: null }).where(eq(accountIndex.accountId, accountId));
  }

  /** Sizes of all folders, from the files up. */
  async updateTotals(accountId: string): Promise<void> {
    await this.db.execute(sql`
      WITH RECURSIVE up AS (
        SELECT parent_id AS id, sum(size_bytes)::bigint AS size, count(*)::bigint AS n, 1 AS depth
        FROM cloud_nodes WHERE account_id = ${accountId} AND NOT is_folder AND parent_id IS NOT NULL GROUP BY parent_id
        UNION ALL
        SELECT f.parent_id, up.size, up.n, up.depth + 1
        FROM up JOIN cloud_nodes f ON f.account_id = ${accountId} AND f.node_id = up.id
        WHERE f.parent_id IS NOT NULL AND up.depth < ${MAX_DEPTH}
      ), total AS (SELECT id, sum(size)::bigint AS size, sum(n)::int AS n FROM up GROUP BY id)
      UPDATE cloud_nodes c SET size_bytes = COALESCE(t.size, 0), file_count = COALESCE(t.n, 0)
      FROM cloud_nodes f LEFT JOIN total t ON t.id = f.node_id
      WHERE c.account_id = ${accountId} AND c.is_folder AND f.account_id = c.account_id AND f.node_id = c.node_id
        AND (c.size_bytes, c.file_count) IS DISTINCT FROM (COALESCE(t.size, 0), COALESCE(t.n, 0))
    `);
  }

  /** Walk a folder in the cloud itself, for one that came back from the trash. */
  async addTree(accountId: string, provider: CloudProvider, top: CloudObject): Promise<void> {
    const [row] = await this.db.select({ gen: accountIndex.gen }).from(accountIndex).where(eq(accountIndex.accountId, accountId));
    await this.put(accountId, [top], row?.gen ?? 0);
    await this.walk(accountId, provider, top, row?.gen ?? 0);
    await this.updateTotals(accountId);
  }

  private async walk(accountId: string, provider: CloudProvider, top: CloudObject, gen: number): Promise<void> {
    const todo = top.isFolder ? [top.id] : [];
    while (todo.length > 0) {
      const found = await Promise.all(
        todo.splice(0, 8).map(async (id) => {
          const both = await Promise.all([withRetry(() => provider.listFolders(id)), withRetry(() => provider.listFiles(id))]);
          return both.flat().map((o) => ({ ...o, parentId: id }));
        }),
      );
      await this.put(accountId, found.flat(), gen);
      for (const o of found.flat()) if (o.isFolder) todo.push(o.id);
    }
  }

  private async existing(accountId: string, ids: string[]): Promise<string[]> {
    const rows = await this.db
      .select({ id: cloudNodes.nodeId })
      .from(cloudNodes)
      .where(and(eq(cloudNodes.accountId, accountId), inArray(cloudNodes.nodeId, ids)));
    return rows.map((r) => r.id);
  }

  private async put(accountId: string, objects: CloudObject[], gen: number): Promise<void> {
    const unique = [...new Map(objects.map((o) => [o.id, o])).values()];
    for (let i = 0; i < unique.length; i += BATCH) {
      const rows = unique.slice(i, i + BATCH).map((o) => ({
        node_id: o.id,
        parent_id: o.parentId ?? null,
        name: clean(o.name),
        is_folder: o.isFolder,
        size_bytes: o.isFolder ? 0 : o.size,
        modified: o.modified?.toISOString() ?? null,
        unavailable: o.unavailable ?? null,
      }));
      await this.db.execute(sql`
        INSERT INTO cloud_nodes (account_id, node_id, parent_id, name, is_folder, size_bytes, modified, unavailable, gen)
        SELECT ${accountId}::uuid, x.node_id, x.parent_id, x.name, x.is_folder, x.size_bytes, x.modified, x.unavailable, ${gen}::int
        FROM json_to_recordset(${JSON.stringify(rows)}::json)
          AS x(node_id text, parent_id text, name text, is_folder boolean, size_bytes bigint, modified timestamptz, unavailable text)
        ON CONFLICT (account_id, node_id) DO UPDATE SET
          parent_id = excluded.parent_id, name = excluded.name, is_folder = excluded.is_folder,
          size_bytes = CASE WHEN excluded.is_folder THEN cloud_nodes.size_bytes ELSE excluded.size_bytes END,
          modified = excluded.modified, unavailable = excluded.unavailable, gen = excluded.gen
      `);
    }
  }

  // ── our own changes, entered at once ──────────────────────────────────────

  async added(accountId: string, o: CloudObject): Promise<void> {
    const [row] = await this.db.select({ gen: accountIndex.gen }).from(accountIndex).where(eq(accountIndex.accountId, accountId));
    if (row) await this.put(accountId, [o], row.gen);
  }

  async renamed(accountId: string, id: string, name: string): Promise<void> {
    await this.db.update(cloudNodes).set({ name: clean(name) }).where(this.is(accountId, id));
  }

  async moved(accountId: string, node: IndexedNode, parentId: string): Promise<void> {
    await this.resize(accountId, node.parentId, -node.size, -node.files);
    await this.db.update(cloudNodes).set({ parentId }).where(this.is(accountId, node.id));
    await this.resize(accountId, parentId, node.size, node.files);
  }

  async removed(accountId: string, node: IndexedNode): Promise<void> {
    await this.resize(accountId, node.parentId, -node.size, -node.files);
    await this.removeTree(accountId, node.id);
  }

  /** A folder and all folders above it became larger or smaller. */
  private async resize(accountId: string, folderId: string | null, bytes: number, files: number): Promise<void> {
    if (!folderId) return;
    await this.db.execute(sql`
      ${this.above(accountId, folderId)}
      UPDATE cloud_nodes SET size_bytes = size_bytes + ${bytes}::bigint, file_count = file_count + ${files}::int
      WHERE account_id = ${accountId} AND node_id IN (SELECT node_id FROM above)
    `);
  }

  private async removeTree(accountId: string, id: string): Promise<void> {
    await this.db.execute(sql`
      WITH RECURSIVE t AS (
        SELECT node_id, 1 AS depth FROM cloud_nodes WHERE account_id = ${accountId} AND node_id = ${id}
        UNION ALL
        SELECT n.node_id, t.depth + 1 FROM cloud_nodes n JOIN t ON n.parent_id = t.node_id
        WHERE n.account_id = ${accountId} AND t.depth < ${MAX_DEPTH}
      )
      DELETE FROM cloud_nodes WHERE account_id = ${accountId} AND node_id IN (SELECT node_id FROM t)
    `);
  }

  // ── reading ───────────────────────────────────────────────────────────────

  async status(userId: string) {
    const rows = await this.db
      .select({
        accountId: providerAccounts.id,
        providerId: providerAccounts.providerId,
        finishedAt: accountIndex.finishedAt,
        error: accountIndex.error,
        cursor: accountIndex.cursor,
        // Everything that lies in no folder: the top folder, and in Drive also "Computers" and shared items.
        files: sql<number>`sum(CASE WHEN ${cloudNodes.isFolder} THEN ${cloudNodes.fileCount} ELSE 1 END)::int`,
        bytes: sql<number>`sum(${cloudNodes.sizeBytes})`.mapWith(Number),
      })
      .from(providerAccounts)
      .leftJoin(accountIndex, eq(accountIndex.accountId, providerAccounts.id))
      .leftJoin(cloudNodes, and(eq(cloudNodes.accountId, accountIndex.accountId), isNull(cloudNodes.parentId)))
      .where(and(eq(providerAccounts.userId, userId), eq(providerAccounts.status, 'active')))
      .groupBy(providerAccounts.id, accountIndex.accountId);
    return rows.map(({ cursor, ...r }) => ({
      ...r,
      hasChanges: cursor !== null,
      progress: this.progress.get(r.accountId) ?? null,
    }));
  }

  /** The account's top folder, or null while there is no complete list yet. */
  async rootOf(accountId: string): Promise<string | null> {
    const [row] = await this.db.select().from(accountIndex).where(eq(accountIndex.accountId, accountId));
    return row?.finishedAt ? row.rootId : null;
  }

  async node(accountId: string, id: string): Promise<IndexedNode | null> {
    const [row] = await this.db.select().from(cloudNodes).where(this.is(accountId, id));
    return row ? toNode(row) : null;
  }

  async children(accountId: string, parentId: string): Promise<(IndexedNode & { hasSubfolders: boolean })[]> {
    const rows = await this.db
      .select({
        row: cloudNodes,
        hasSubfolders: sql<boolean>`cloud_nodes.is_folder AND EXISTS (
          SELECT 1 FROM cloud_nodes s WHERE s.account_id = ${accountId} AND s.parent_id = cloud_nodes.node_id AND s.is_folder)`,
      })
      .from(cloudNodes)
      .where(and(eq(cloudNodes.accountId, accountId), eq(cloudNodes.parentId, parentId)));
    return rows.map((r) => ({ ...toNode(r.row), hasSubfolders: r.hasSubfolders }));
  }

  /** From the top of the account down to this one, itself included. */
  async lineage(accountId: string, id: string): Promise<{ id: string; name: string }[]> {
    const res = await this.db.execute(sql`${this.above(accountId, id)} SELECT node_id, name FROM above ORDER BY depth DESC`);
    return res.rows.map((r) => ({ id: String(r.node_id), name: String(r.name) }));
  }

  /** Where a node is, without the name of the account's top folder. */
  async pathOf(accountId: string, id: string): Promise<string> {
    const line = await this.lineage(accountId, id);
    const root = await this.rootOf(accountId);
    return line.filter((n) => n.id !== root).map((n) => n.name).join('/');
  }

  async filesBelow(accountId: string, folderId: string): Promise<TreeFile[]> {
    const res = await this.db.execute(sql`
      WITH RECURSIVE t AS (
        SELECT node_id, is_folder, size_bytes, modified, ''::text AS path, 1 AS depth
        FROM cloud_nodes WHERE account_id = ${accountId} AND node_id = ${folderId}
        UNION ALL
        SELECT n.node_id, n.is_folder, n.size_bytes, n.modified, t.path || '/' || n.name, t.depth + 1
        FROM cloud_nodes n JOIN t ON n.parent_id = t.node_id
        WHERE n.account_id = ${accountId} AND t.depth < ${MAX_DEPTH}
      )
      SELECT path, size_bytes, modified FROM t WHERE NOT is_folder
    `);
    return res.rows.map((r) => ({
      path: String(r.path),
      size: Number(r.size_bytes),
      modified: r.modified ? new Date(r.modified as string) : undefined,
    }));
  }

  /** The same name anywhere in the account; for a file also the same size. Largest first. */
  async namesakes(accountId: string, o: { name: string; isFolder: boolean; size: number }, limit: number): Promise<IndexedNode[]> {
    const rows = await this.db
      .select()
      .from(cloudNodes)
      .where(
        and(
          eq(cloudNodes.accountId, accountId),
          sql`lower(${cloudNodes.name}) = lower(${clean(o.name)})`,
          eq(cloudNodes.isFolder, o.isFolder),
          o.isFolder ? undefined : eq(cloudNodes.sizeBytes, o.size),
        ),
      )
      .orderBy(sql`${cloudNodes.sizeBytes} DESC`)
      .limit(limit);
    return rows.map(toNode);
  }

  async searchFolders(accountId: string, text: string): Promise<{ id: string; name: string }[]> {
    const rows = await this.db
      .select({ id: cloudNodes.nodeId, name: cloudNodes.name })
      .from(cloudNodes)
      .where(and(eq(cloudNodes.accountId, accountId), eq(cloudNodes.isFolder, true), sql`strpos(lower(${cloudNodes.name}), lower(${text})) > 0`))
      .orderBy(sql`length(${cloudNodes.name})`)
      .limit(50);
    return rows;
  }

  /**
   * For a transfer: lists folders from the database instead of from the cloud, brought up
   * to date first. Null where the cloud keeps its own list at hand (MEGA) or none is there yet.
   */
  async lister(accountId: string): Promise<Pick<CloudProvider, 'listFiles' | 'listFolders' | 'getMetadata'> | null> {
    const [row] = await this.db.select().from(accountIndex).where(eq(accountIndex.accountId, accountId));
    if (!row?.finishedAt || !row.cursor) return null;
    await this.idle(accountId);
    await this.sync(accountId);
    const toObject = (n: IndexedNode): CloudObject => ({ ...n, path: n.name, size: n.isFolder ? 0 : n.size, parentId: n.parentId ?? undefined });
    const list = async (id: string | null, folders: boolean) =>
      (await this.children(accountId, !id || id === 'root' ? row.rootId! : id)).filter((n) => n.isFolder === folders).map(toObject);
    return {
      listFolders: (id) => list(id, true),
      listFiles: (id) => list(id, false),
      getMetadata: async (id) => {
        const n = await this.node(accountId, id);
        return n ? toObject(n) : (await this.connect(accountId)).getMetadata(id);
      },
    };
  }

  async connect(accountId: string): Promise<CloudProvider> {
    const account = await this.account(accountId);
    if (!account) throw new Error('account not found');
    return this.registry.connect(account);
  }

  private async account(id: string): Promise<AccountRow | null> {
    const [row] = await this.db
      .select({ id: providerAccounts.id, providerId: providerAccounts.providerId, authBlob: providerAccounts.authBlob })
      .from(providerAccounts)
      .where(eq(providerAccounts.id, id));
    return row ?? null;
  }

  private is(accountId: string, id: string) {
    return and(eq(cloudNodes.accountId, accountId), eq(cloudNodes.nodeId, id));
  }

  /** A node and everything it lies in, as the query "above". */
  private above(accountId: string, id: string): SQL {
    return sql`
      WITH RECURSIVE above AS (
        SELECT node_id, parent_id, name, 1 AS depth FROM cloud_nodes WHERE account_id = ${accountId} AND node_id = ${id}
        UNION ALL
        SELECT p.node_id, p.parent_id, p.name, above.depth + 1 FROM cloud_nodes p JOIN above ON p.node_id = above.parent_id
        WHERE p.account_id = ${accountId} AND above.depth < ${MAX_DEPTH}
      )`;
  }
}

function toNode(r: typeof cloudNodes.$inferSelect): IndexedNode {
  return {
    id: r.nodeId,
    parentId: r.parentId,
    name: r.name,
    isFolder: r.isFolder,
    size: r.sizeBytes,
    files: r.isFolder ? r.fileCount : 1,
    modified: r.modified ?? undefined,
    unavailable: r.unavailable ?? undefined,
  };
}
