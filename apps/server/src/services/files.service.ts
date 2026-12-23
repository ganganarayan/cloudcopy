import { and, desc, eq, lte, notInArray, or } from 'drizzle-orm';
import { ProviderError } from '@cloudcopy/provider-sdk';
import type { Db } from '../db/client.js';
import { jobs, trashItems } from '../db/schema.js';
import type { IProviderRegistry } from '../providers/registry.js';
import type { SelectionEntry } from '../engine/scan.js';
import type { FileIndex, IndexedNode } from './file-index.service.js';
import type { LogService } from './log.service.js';

/** How long a deleted item can be restored. Google uses the same time for its own bin. */
export const TRASH_DAYS = 30;
const PURGE_EVERY_MS = 60 * 60_000;
/** Clouds round file dates, MEGA to whole seconds. */
const SAME_DATE_MS = 2000;

/** Something the user has to know, not a fault of the program. */
export class FilesError extends Error {
  constructor(
    message: string,
    readonly statusCode = 409,
    /** Names that already exist where the items would go. */
    readonly duplicates?: string[],
  ) {
    super(message);
  }
}

export interface Outcome {
  done: number;
  failed: { name: string; message: string }[];
}

export interface Comparison {
  /** Already there, with the same size and not older. */
  same: number;
  /** There, but with another size or an older date. */
  different: number;
  missing: number;
}

export interface DuplicateReport {
  id: string;
  name: string;
  isFolder: boolean;
  files: number;
  /** The same name in the folder it would go into. */
  there: Comparison | null;
  /** The same name elsewhere in that account. */
  elsewhere: ({ path: string; files: number; size: number } & Comparison)[];
}

/** Move, rename, delete and restore in one account, and the search for duplicates across two. */
export class FilesService {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly index: FileIndex,
    private readonly registry: IProviderRegistry,
    private readonly log: LogService,
  ) {}

  start(): void {
    const purge = () => void this.purgeDue().catch((err: Error) => this.log.warn('system', 'trash not emptied', { err: err.message }));
    purge();
    this.timer = setInterval(purge, PURGE_EVERY_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  // ── operations ────────────────────────────────────────────────────────────

  async createFolder(accountId: string, parentId: string, name: string, allowDuplicates = false): Promise<void> {
    const parent = await this.folder(accountId, parentId);
    if (!allowDuplicates) await this.warnDuplicates(accountId, parent, [name]);
    const provider = await this.index.connect(accountId);
    const made = await provider.createFolder(parent.id, name);
    await this.index.added(accountId, { ...made, parentId: parent.id });
  }

  async rename(accountId: string, id: string, name: string, allowDuplicates = false): Promise<void> {
    const [node] = await this.nodes(accountId, [id]);
    if (node!.name === name) return;
    if (!allowDuplicates && node!.parentId) {
      await this.warnDuplicates(accountId, await this.folder(accountId, node!.parentId), [name], [id]);
    }
    await (await this.index.connect(accountId)).rename(id, name);
    await this.index.renamed(accountId, id, name);
  }

  async move(accountId: string, ids: string[], toId: string, allowDuplicates = false): Promise<Outcome> {
    const target = await this.folder(accountId, toId);
    const nodes = (await this.nodes(accountId, ids)).filter((n) => n.parentId !== target.id);
    const above = new Set((await this.index.lineage(accountId, target.id)).map((n) => n.id));
    const inside = nodes.find((n) => above.has(n.id));
    if (inside) throw new FilesError(`"${inside.name}" cannot be moved into itself`, 400);
    if (!allowDuplicates) await this.warnDuplicates(accountId, target, nodes.map((n) => n.name));
    const provider = await this.index.connect(accountId);
    return this.each(nodes, async (n) => {
      await provider.move(n.id, target.id);
      await this.index.moved(accountId, n, target.id);
    });
  }

  async trash(accountId: string, userId: string, ids: string[]): Promise<Outcome> {
    const nodes = await this.nodes(accountId, ids);
    const provider = await this.index.connect(accountId);
    return this.each(nodes, async (n) => {
      const path = await this.index.pathOf(accountId, n.id);
      await provider.delete(n.id);
      await this.db.insert(trashItems).values({
        accountId,
        userId,
        nodeId: n.id,
        parentId: n.parentId,
        name: n.name,
        path,
        isFolder: n.isFolder,
        sizeBytes: n.size,
        fileCount: n.files,
        purgeAt: new Date(Date.now() + TRASH_DAYS * 24 * 60 * 60_000),
      });
      await this.index.removed(accountId, n);
    });
  }

  // ── trash ─────────────────────────────────────────────────────────────────

  listTrash(userId: string) {
    return this.db
      .select()
      .from(trashItems)
      .where(and(eq(trashItems.userId, userId), eq(trashItems.state, 'trashed')))
      .orderBy(desc(trashItems.deletedAt))
      .limit(1000);
  }

  /** Puts an item back where it was, or at the top of the account when that folder is gone. */
  async restore(userId: string, id: string): Promise<{ path: string }> {
    const [item] = await this.db.select().from(trashItems).where(and(eq(trashItems.id, id), eq(trashItems.userId, userId)));
    if (!item || item.state !== 'trashed') throw new FilesError('This item is no longer in the trash', 404);
    const root = await this.index.rootOf(item.accountId);
    if (!root) throw new FilesError(NOT_READY);
    const parent = item.parentId ? await this.index.node(item.accountId, item.parentId) : null;
    const parentId = parent?.id ?? root;
    const provider = await this.index.connect(item.accountId);
    if ((await provider.inTrash!(item.nodeId)) === null) {
      await this.settle(item.id, 'purged');
      throw new FilesError('This item has been deleted for good, so it cannot be restored', 404);
    }
    await provider.restore!(item.nodeId, parentId);
    await this.settle(item.id, 'restored');
    const top = await provider.getMetadata(item.nodeId);
    await this.index.addTree(item.accountId, provider, { ...top, parentId });
    return { path: await this.index.pathOf(item.accountId, item.nodeId) };
  }

  /** Delete for good what was put in the trash here and is still in it after its time. */
  async purgeDue(now = new Date()): Promise<void> {
    const due = await this.db
      .select()
      .from(trashItems)
      .where(and(eq(trashItems.state, 'trashed'), lte(trashItems.purgeAt, now)));
    for (const accountId of new Set(due.map((d) => d.accountId))) {
      // A fresh connection: the item may have been restored in the cloud's own app a moment ago.
      this.registry.invalidate(accountId);
      for (const item of due.filter((d) => d.accountId === accountId)) {
        try {
          const provider = await this.index.connect(accountId);
          const state = await provider.inTrash!(item.nodeId);
          if (state) await provider.purge!(item.nodeId);
          await this.settle(item.id, state === false ? 'restored' : 'purged');
          this.log.info('system', state === false ? 'trash: was restored elsewhere, kept' : 'trash: deleted for good', { name: item.name });
        } catch (err) {
          this.log.warn('system', 'trash: could not be deleted, trying again later', { name: item.name, err: (err as Error).message });
        }
      }
    }
  }

  private async settle(id: string, state: 'restored' | 'purged'): Promise<void> {
    await this.db.update(trashItems).set({ state }).where(eq(trashItems.id, id));
  }

  // ── duplicates ────────────────────────────────────────────────────────────

  /** Null when one of the two lists is not complete yet, so nothing can be said. */
  async findDuplicates(sourceId: string, destId: string, nodeIds: string[], destFolderId: string): Promise<DuplicateReport[] | null> {
    const [sourceRoot, destRoot] = await Promise.all([this.index.rootOf(sourceId), this.index.rootOf(destId)]);
    if (!sourceRoot || !destRoot) return null;
    const folderId = destFolderId === 'root' ? destRoot : destFolderId;
    const there = await this.index.children(destId, folderId);
    const out: DuplicateReport[] = [];
    for (const id of nodeIds) {
      const item = await this.index.node(sourceId, id);
      if (!item) continue;
      // Names match exactly in the transfer too.
      const here = there.find((n) => n.name === item.name && n.isFolder === item.isFolder);
      const namesakes = (await this.index.namesakes(destId, item, 6)).filter((n) => n.id !== here?.id);
      if (!here && namesakes.length === 0) continue;
      const files = item.isFolder ? await this.index.filesBelow(sourceId, item.id) : null;
      const against = async (n: IndexedNode) =>
        files ? compare(files, await this.index.filesBelow(destId, n.id)) : compare([{ path: '', ...item }], [{ path: '', ...n }]);
      // A folder elsewhere that shares no file is only a folder with the same name, not a copy.
      const elsewhere = (
        await Promise.all(
          namesakes.map(async (n) => ({ path: await this.index.pathOf(destId, n.id), files: n.files, size: n.size, ...(await against(n)) })),
        )
      )
        .filter((e) => !item.isFolder || e.same + e.different > 0)
        .slice(0, 3);
      if (!here && elsewhere.length === 0) continue;
      out.push({
        id: item.id,
        name: item.name,
        isFolder: item.isFolder,
        files: item.files,
        there: here ? await against(here) : null,
        elsewhere,
      });
    }
    return out;
  }

  private async warnDuplicates(accountId: string, parent: IndexedNode, names: string[], except: string[] = []): Promise<void> {
    const taken = new Set((await this.index.children(accountId, parent.id)).filter((n) => !except.includes(n.id)).map((n) => n.name.toLowerCase()));
    const twice = names.filter((n) => taken.has(n.toLowerCase()));
    if (twice.length > 0) throw new FilesError(`Already exists in "${parent.name}": ${twice.join(', ')}`, 409, twice);
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private async folder(accountId: string, id: string): Promise<IndexedNode> {
    await this.index.idle(accountId);
    const root = await this.index.rootOf(accountId);
    if (!root) throw new FilesError(NOT_READY);
    const node = await this.index.node(accountId, id === 'root' ? root : id);
    if (!node?.isFolder) throw new FilesError('This folder no longer exists. Press Refresh.', 404);
    return node;
  }

  /** The items, after checking that they exist, can be changed and are not part of a running transfer. */
  private async nodes(accountId: string, ids: string[]): Promise<IndexedNode[]> {
    await this.index.idle(accountId);
    const root = await this.index.rootOf(accountId);
    if (!root) throw new FilesError(NOT_READY);
    if (ids.includes(root)) throw new FilesError('The top folder itself cannot be changed', 400);
    const active = await this.db
      .select()
      .from(jobs)
      .where(
        and(
          or(eq(jobs.sourceAccountId, accountId), eq(jobs.destAccountId, accountId)),
          notInArray(jobs.state, ['completed', 'failed', 'cancelled']),
        ),
      );
    const out: IndexedNode[] = [];
    for (const id of new Set(ids)) {
      const node = await this.index.node(accountId, id);
      if (!node) throw new FilesError('One of these items no longer exists. Press Refresh.', 404);
      const line = await this.index.lineage(accountId, id); // from the top down to the item
      if (line.some((n) => n.id !== id && ids.includes(n.id))) continue; // goes along with its folder
      for (const job of active) {
        const chosen = job.sourceSelection as SelectionEntry[];
        const uses: string[] = [];
        if (job.sourceAccountId === accountId) {
          if (line.some((n) => chosen.some((c) => c.nodeId === n.id))) uses.push(id);
          uses.push(...chosen.map((c) => c.nodeId));
        }
        if (job.destAccountId === accountId) {
          const dest = job.destFolderId === 'root' ? root : job.destFolderId;
          uses.push(dest);
          // The folders the transfer is filling have the names of the chosen ones.
          const first = line[line.findIndex((n) => n.id === dest) + 1];
          if (first && line.some((n) => n.id === dest) && chosen.some((c) => c.path.split('/').pop() === first.name)) uses.push(id);
        }
        const inUse = uses.includes(id) || (await this.contains(accountId, id, uses));
        if (inUse) throw new FilesError(`"${node.name}" is in use by the transfer "${job.name}". Wait until it has finished, or cancel it.`);
      }
      out.push(node);
    }
    return out;
  }

  private async contains(accountId: string, folderId: string, ids: string[]): Promise<boolean> {
    for (const id of new Set(ids)) if ((await this.index.lineage(accountId, id)).some((n) => n.id === folderId)) return true;
    return false;
  }

  private async each(nodes: IndexedNode[], work: (n: IndexedNode) => Promise<void>): Promise<Outcome> {
    const out: Outcome = { done: 0, failed: [] };
    for (const n of nodes) {
      try {
        await work(n);
        out.done++;
      } catch (err) {
        const message = err instanceof ProviderError && err.code === 'not_found' ? 'no longer exists, press Refresh' : (err as Error).message;
        out.failed.push({ name: n.name, message });
      }
    }
    return out;
  }
}

const NOT_READY = 'The file list of this account is still being made. Try again when the bar at the bottom has finished.';

interface Comparable {
  path: string;
  size: number;
  modified?: Date;
}

/** How much of `wanted` is already in `present`, by place and name. */
export function compare(wanted: Comparable[], present: Comparable[]): Comparison {
  const byPath = new Map<string, Comparable[]>();
  for (const p of present) {
    const same = byPath.get(p.path);
    if (same) same.push(p);
    else byPath.set(p.path, [p]);
  }
  const out: Comparison = { same: 0, different: 0, missing: 0 };
  for (const w of wanted) {
    const found = byPath.get(w.path);
    if (!found) out.missing++;
    else if (found.some((f) => f.size === w.size && !(w.modified && f.modified && w.modified.getTime() > f.modified.getTime() + SAME_DATE_MS))) out.same++;
    else out.different++;
  }
  return out;
}
