import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import type { ChangePage, CloudObject, CloudProvider } from '@cloudcopy/provider-sdk';
import { ProviderError } from '@cloudcopy/provider-sdk';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobs, providerAccounts, trashItems, users } from '../src/db/schema.js';
import { LogService } from '../src/services/log.service.js';
import { FileIndex } from '../src/services/file-index.service.js';
import { FilesError, FilesService } from '../src/services/files.service.js';
import { scanSelection } from '../src/engine/scan.js';
import { FakeRegistry } from './fakes.js';

const PORT = 54337;
const DAY = 24 * 60 * 60_000;

/** A cloud in memory, with a trash and, like Drive, a list of what changed. */
class FakeCloud {
  nodes = new Map<string, CloudObject & { parentId?: string }>([['top', { id: 'top', name: 'My Drive', path: '', isFolder: true, size: 0 }]]);
  trash = new Set<string>();
  log: string[] = [];
  listings = 0;
  fullScans = 0;
  scanFails = false;
  private seq = 0;

  constructor(readonly feed: boolean) {
    if (!feed) Object.assign(this, { startCursor: undefined, changes: undefined });
  }
  add(parentId: string, name: string, size?: number, modified = new Date('2020-01-01T00:00:00Z')): string {
    const id = `n${++this.seq}`;
    this.nodes.set(id, { id, name, path: name, isFolder: size === undefined, size: size ?? 0, parentId, modified });
    this.log.push(id);
    return id;
  }
  private gone(id: string): boolean {
    for (let n = this.nodes.get(id); n; n = this.nodes.get(n.parentId ?? '')) if (this.trash.has(n.id)) return true;
    return !this.nodes.has(id);
  }
  private in(parent: string | null | undefined, isFolder: boolean) {
    this.listings++;
    const p = !parent || parent === 'root' ? 'top' : parent;
    return Promise.resolve([...this.nodes.values()].filter((n) => n.parentId === p && n.isFolder === isFolder && !this.gone(n.id)));
  }
  listFolders = (p?: string | null) => this.in(p, true);
  listFiles = (p?: string | null) => this.in(p, false);
  getMetadata = (id: string) => {
    const n = this.nodes.get(id === 'root' ? 'top' : id);
    return n ? Promise.resolve(n) : Promise.reject(new ProviderError('not_found', id));
  };
  async *listAll(): AsyncGenerator<CloudObject[]> {
    this.fullScans++;
    const all = [...this.nodes.values()].filter((n) => n.id !== 'top' && !this.gone(n.id));
    yield all.slice(0, 3);
    if (this.scanFails) throw new Error('connection gone');
    yield all.slice(3);
  }
  startCursor = () => Promise.resolve(String(this.log.length));
  changes = (cursor: string): Promise<ChangePage> => {
    if (cursor === 'too old') return Promise.reject(new ProviderError('session_expired', '410'));
    const ids = [...new Set(this.log.slice(Number(cursor), Number(cursor) + 2))];
    const next = Math.min(this.log.length, Number(cursor) + 2);
    return Promise.resolve({
      changed: ids.filter((id) => !this.gone(id)).map((id) => this.nodes.get(id)!),
      removed: ids.filter((id) => this.gone(id)),
      cursor: String(next),
      more: next < this.log.length,
    });
  };
  quota = () => Promise.resolve({ totalBytes: null, usedBytes: 1000 });
  move = (id: string, to: string) => this.change(id, { parentId: to });
  rename = (id: string, name: string) => this.change(id, { name });
  private change(id: string, what: Partial<CloudObject>) {
    Object.assign(this.nodes.get(id)!, what);
    this.log.push(id);
    return Promise.resolve();
  }
  delete = (id: string) => {
    this.trash.add(id);
    return this.change(id, {});
  };
  createFolder = (parent: string | null, name: string) => Promise.resolve(this.nodes.get(this.add(parent!, name))!);
  inTrash = (id: string) => Promise.resolve(this.nodes.has(id) ? this.trash.has(id) : null);
  restore = (id: string, parentId: string) => {
    this.trash.delete(id);
    return this.change(id, { parentId });
  };
  purge = (id: string) => {
    this.nodes.delete(id);
    this.trash.delete(id);
    return Promise.resolve();
  };
}

let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let userId: string;
let a: string; // MEGA: no list of changes
let b: string; // Drive
let mega: FakeCloud;
let drive: FakeCloud;
let index: FileIndex;
let files: FilesService;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-files-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(`postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`);
  await runMigrations(handle.db);
  await seedProviders(handle.db);
  const [u] = await handle.db.insert(users).values({ googleSub: 'test', email: 'test@t.co', role: 'user' }).returning({ id: users.id });
  userId = u!.id;
});
afterAll(async () => {
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await handle.db.delete(jobs);
  await handle.db.delete(providerAccounts);
  const add = async (providerId: string) =>
    (await handle.db.insert(providerAccounts).values({ userId, providerId, label: providerId, authBlob: Buffer.from('x'), authMeta: {} }).returning({ id: providerAccounts.id }))[0]!.id;
  a = await add('mega');
  b = await add('gdrive');
  mega = new FakeCloud(false);
  drive = new FakeCloud(true);
  const registry = new FakeRegistry(new Map([[a, mega], [b, drive]] as unknown as [string, CloudProvider][]));
  const log = new LogService(handle.db, { level: 'silent' });
  index = new FileIndex(handle.db, registry, log);
  files = new FilesService(handle.db, index, registry, log);
});

const names = async (account: string, id: string) => (await index.children(account, id)).map((n) => n.name).sort();
const size = async (account: string, id: string) => {
  const n = await index.node(account, id);
  return n && [n.size, n.files];
};

describe('file list in the database', () => {
  it('holds the whole account, with the size of every folder', async () => {
    const photos = drive.add('top', 'Photos');
    const y2020 = drive.add(photos, '2020');
    drive.add(y2020, 'a.jpg', 100);
    drive.add(photos, 'b.jpg', 20);
    drive.add('top', 'c\0.txt', 3); // PostgreSQL does not take NUL
    const empty = drive.add('top', 'Empty');
    const laptop = drive.add('', 'My Laptop'); // under Computers, so in no folder
    drive.nodes.get(laptop)!.parentId = undefined;
    drive.add(laptop, 'd.txt', 1000);
    await index.start();

    expect(await names(b, 'top')).toEqual(['Empty', 'Photos', 'c.txt']);
    expect(await size(b, 'top')).toEqual([123, 3]);
    expect(await size(b, photos)).toEqual([120, 2]);
    expect(await size(b, y2020)).toEqual([100, 1]);
    expect(await size(b, empty)).toEqual([0, 0]);
    const top = await index.children(b, 'top');
    expect(top.filter((n) => n.hasSubfolders).map((n) => n.name)).toEqual(['Photos']);
    expect(await index.pathOf(b, y2020)).toBe('Photos/2020');
    expect((await index.searchFolders(b, 'PHOTO')).map((f) => f.id)).toEqual([photos]);
    const status = (await index.status(userId)).find((s) => s.accountId === b)!;
    expect(status).toMatchObject({ files: 4, bytes: 1123, error: null, progress: null });
    expect(status.finishedAt).toBeInstanceOf(Date);
  });

  it('reads only what changed, also across pages of changes', async () => {
    const old = drive.add('top', 'Old');
    const inner = drive.add(old, 'Inner');
    drive.add(inner, 'keep.txt', 5);
    drive.add(old, 'lost.txt', 7);
    const bin = drive.add('top', 'Bin');
    drive.add(bin, 'in-bin.txt', 9);
    await drive.delete(bin);
    await index.sync(b);
    expect(await names(b, 'top')).toEqual(['Old']);

    await drive.move(inner, 'top'); // taken out of the folder that is then deleted
    await drive.delete(old);
    drive.add('top', 'new.txt', 1);
    await drive.restore(bin, 'top'); // says nothing about the file inside
    await index.sync(b);
    expect(drive.fullScans).toBe(1);
    expect(await names(b, 'top')).toEqual(['Bin', 'Inner', 'new.txt']);
    expect(await names(b, inner)).toEqual(['keep.txt']);
    expect(await names(b, bin)).toEqual(['in-bin.txt']);
    expect(await size(b, 'top')).toEqual([15, 3]);
    expect(await index.node(b, old)).toBeNull();
  });

  it('scans again in full where there are no changes to ask for, and drops what is gone', async () => {
    const x = mega.add('top', 'x.txt', 5);
    mega.add('top', 'y.txt', 6);
    await index.sync(a);
    await mega.delete(x);
    await index.sync(a);
    expect(mega.fullScans).toBe(2);
    expect(await names(a, 'top')).toEqual(['y.txt']);
    expect(await size(a, 'top')).toEqual([6, 1]);
  });

  it('a scan that breaks off counts as none, and is done again', async () => {
    drive.add('top', 'a.txt', 1);
    drive.scanFails = true;
    await expect(index.sync(b)).rejects.toThrow('connection gone');
    expect(await index.rootOf(b)).toBeNull();
    expect((await index.status(userId)).find((s) => s.accountId === b)).toMatchObject({ error: 'connection gone', finishedAt: null });
    drive.scanFails = false;
    await index.start();
    expect(await index.rootOf(b)).toBe('top');
  });

  it('gives a transfer the same files as the cloud itself', async () => {
    const f = drive.add('top', 'Folder');
    const sub = drive.add(f, 'Sub');
    drive.add(sub, 'a.txt', 4);
    drive.add(f, 'None');
    expect(await index.lister(b)).toBeNull();
    await index.sync(b);
    drive.add(sub, 'late.txt', 4); // added after the scan
    const choice = [{ nodeId: f, path: 'Folder', isFolder: true }];
    const direct = await scanSelection(drive as unknown as CloudProvider, choice, true);
    const asked = drive.listings;
    const listed = await scanSelection((await index.lister(b))!, choice, true);
    expect(drive.listings).toBe(asked);
    const paths = (s: typeof direct) => [s.files.map((x) => [x.sourcePath, x.sizeBytes]).sort(), s.emptyDirs];
    expect(paths(listed)).toEqual(paths(direct));
    expect(listed.files).toHaveLength(2);
  });
});

describe('changing files', () => {
  it('moves folders, with a warning when the name is taken', async () => {
    const laptop = drive.add('top', 'Laptop Backup');
    const apps = drive.add('top', 'Apps');
    drive.add(apps, 'a.exe', 50);
    drive.add(laptop, 'apps');
    await index.sync(b);
    await expect(files.move(b, [apps], laptop)).rejects.toMatchObject({ duplicates: ['Apps'] });
    expect(drive.nodes.get(apps)!.parentId).toBe('top');
    expect(await files.move(b, [apps], laptop, true)).toEqual({ done: 1, failed: [] });
    expect(drive.nodes.get(apps)!.parentId).toBe(laptop);
    expect(await names(b, 'top')).toEqual(['Laptop Backup']);
    expect(await size(b, laptop)).toEqual([50, 1]);
    expect(await size(b, 'top')).toEqual([50, 1]);
    await expect(files.move(b, [laptop], apps)).rejects.toThrow('into itself');
    await expect(files.move(b, ['top'], apps)).rejects.toThrow('top folder');
    await files.move(b, [apps], 'root');
    expect(await size(b, laptop)).toEqual([0, 0]);
  });

  it('makes and renames folders', async () => {
    const x = drive.add('top', 'X');
    await index.sync(b);
    await expect(files.createFolder(b, 'root', 'x')).rejects.toBeInstanceOf(FilesError);
    await files.createFolder(b, 'root', 'Y');
    await files.rename(b, x, 'x'); // only its own name is in the way
    expect(await names(b, 'top')).toEqual(['Y', 'x']);
    await expect(files.rename(b, x, 'Y')).rejects.toMatchObject({ duplicates: ['Y'] });
  });

  it('leaves alone what a running transfer uses', async () => {
    const from = drive.add('top', 'From');
    const part = drive.add(from, 'Part');
    const free = drive.add('top', 'Free');
    const to = mega.add('top', 'To');
    const other = mega.add(to, 'Other');
    const filling = mega.add(to, 'Part');
    await index.start();
    const job = { userId, name: 'J', sourceAccountId: b, destAccountId: a, destFolderId: to, state: 'running' as const };
    await handle.db.insert(jobs).values({ ...job, sourceSelection: [{ nodeId: part, path: 'From/Part', isFolder: true }] });
    await expect(files.trash(b, userId, [from])).rejects.toThrow('in use by the transfer "J"');
    await expect(files.trash(b, userId, [part])).rejects.toThrow('in use');
    await expect(files.rename(a, to, 'T')).rejects.toThrow('in use');
    await expect(files.trash(a, userId, [filling])).rejects.toThrow('in use');
    expect((await files.trash(b, userId, [free])).done).toBe(1);
    expect((await files.trash(a, userId, [other])).done).toBe(1);
  });
});

describe('trash', () => {
  it('deletes to the trash, restores in the old place, and deletes for good only after 30 days', async () => {
    const f = drive.add('top', 'F');
    const g = drive.add(f, 'G');
    const inside = drive.add(g, 'a.txt', 10);
    const c = drive.add('top', 'c.txt', 5);
    await index.sync(b);
    // The file lies in the folder that is deleted too, so it counts once.
    expect(await files.trash(b, userId, [g, inside, c])).toEqual({ done: 2, failed: [] });
    expect(await size(b, 'top')).toEqual([0, 0]);
    const listed = await files.listTrash(userId);
    expect(listed.map((t) => [t.path, t.sizeBytes, t.fileCount]).sort()).toEqual([['F/G', 10, 1], ['c.txt', 5, 1]]);
    expect(Math.round((listed[0]!.purgeAt.getTime() - Date.now()) / DAY)).toBe(30);

    await files.purgeDue(new Date(Date.now() + 29 * DAY));
    expect(drive.nodes.has(g)).toBe(true);
    expect(await files.restore(userId, listed.find((t) => t.name === 'G')!.id)).toEqual({ path: 'F/G' });
    expect(await size(b, f)).toEqual([10, 1]);

    await files.purgeDue(new Date(Date.now() + 31 * DAY));
    expect(drive.nodes.has(g)).toBe(true);
    expect(drive.nodes.has(c)).toBe(false);
    expect(await files.listTrash(userId)).toEqual([]);
  });

  it('never deletes for good what was restored in the cloud itself', async () => {
    const x = drive.add('top', 'x.txt', 1);
    await index.sync(b);
    await files.trash(b, userId, [x]);
    await drive.restore(x, 'top');
    await files.purgeDue(new Date(Date.now() + 31 * DAY));
    expect(drive.nodes.has(x)).toBe(true);
    const [row] = await handle.db.select().from(trashItems).where(eq(trashItems.nodeId, x));
    expect(row!.state).toBe('restored');
  });

  it('restores to the top when the old folder is gone, and says when it is too late', async () => {
    const f = drive.add('top', 'F');
    const x = drive.add(f, 'x.txt', 1);
    const y = drive.add(f, 'y.txt', 1);
    await index.sync(b);
    await files.trash(b, userId, [x, y]);
    await files.trash(b, userId, [f]);
    const item = async (name: string) => (await files.listTrash(userId)).find((t) => t.name === name)!.id;
    expect(await files.restore(userId, await item('x.txt'))).toEqual({ path: 'x.txt' });
    await drive.purge(y);
    await expect(files.restore(userId, await item('y.txt'))).rejects.toThrow('deleted for good');
    expect((await files.listTrash(userId)).map((t) => t.name)).toEqual(['F']);
  });
});

describe('duplicates before a transfer', () => {
  it('compares with the same name in the target and elsewhere', async () => {
    const photos = mega.add('top', 'Photos');
    mega.add(photos, 'same.jpg', 1);
    mega.add(photos, 'size.jpg', 2);
    mega.add(photos, 'newer.jpg', 3, new Date('2024-01-01T00:00:00Z'));
    mega.add(mega.add(photos, 'Sub'), 'missing.jpg', 4);
    const fresh = mega.add('top', 'Fresh');
    const doc = mega.add('top', 'doc.pdf', 9);
    const target = drive.add('top', 'Target');
    const there = drive.add(target, 'Photos');
    drive.add(there, 'same.jpg', 1);
    drive.add(there, 'size.jpg', 99);
    drive.add(there, 'newer.jpg', 3);
    drive.add(target, 'doc.pdf', 8); // same name, other size
    drive.add(drive.add('top', 'Else'), 'doc.pdf', 9);
    expect(await files.findDuplicates(a, b, [photos], target)).toBeNull();
    await index.start();
    const found = (await files.findDuplicates(a, b, [photos, fresh, doc], target))!;
    expect(found.map((d) => d.name)).toEqual(['Photos', 'doc.pdf']);
    expect(found[0]).toMatchObject({ id: photos, files: 4, there: { same: 1, different: 2, missing: 1 }, elsewhere: [] });
    expect(found[1]!.there).toEqual({ same: 0, different: 1, missing: 0 });
    expect(found[1]!.elsewhere).toMatchObject([{ path: 'Else/doc.pdf', same: 1 }]);
    expect((await files.findDuplicates(a, b, [photos], 'root'))![0]).toMatchObject({ there: null, elsewhere: [{ path: 'Target/Photos' }] });
  });

  it('leaves out a folder elsewhere that only shares the name', async () => {
    const mine = mega.add('top', 'Mega');
    mega.add(mine, 'video.mp4', 5);
    drive.add(drive.add(drive.add('top', 'Downloads'), 'Mega'), 'readme.txt', 7);
    const target = drive.add('top', 'Backup');
    await index.start();
    expect(await files.findDuplicates(a, b, [mine], target)).toEqual([]);
  });
});
