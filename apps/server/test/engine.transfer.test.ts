import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import type { CloudProvider } from '@cloudcopy/provider-sdk';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobFiles, jobs, providerAccounts, uploadSessions, users } from '../src/db/schema.js';
import { LogService } from '../src/services/log.service.js';
import { EventService } from '../src/services/event.service.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { TransferEngine } from '../src/engine/engine.js';
import { FakeDestProvider, FakeRegistry, FakeSourceProvider, genBytes } from './fakes.js';

const PORT = 54330;
let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let userId: string;
let sourceAccountId: string;
let destAccountId: string;

const config = loadConfig({
  DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
  CREDENTIALS_KEY: randomBytes(32).toString('base64'),
  LOG_LEVEL: 'silent',
  ENGINE_CHUNK_SIZE: '262144', // 256 KiB so 1 MB files span multiple chunks
} as NodeJS.ProcessEnv);

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - start > timeoutMs) throw new Error('poll timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const jobState = (id: string) =>
  handle.db.select({ state: jobs.state }).from(jobs).where(eq(jobs.id, id)).limit(1).then((r) => r[0]?.state);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-eng-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(config.DATABASE_URL);
  await runMigrations(handle.db);
  await seedProviders(handle.db);

  const [u] = await handle.db.insert(users).values({ googleSub: 'test', email: 'test@t.co', role: 'admin' }).returning({ id: users.id });
  userId = u!.id;
  const [src] = await handle.db
    .insert(providerAccounts)
    .values({ userId, providerId: 'mega', label: 'src', authBlob: Buffer.from('x'), authMeta: {} })
    .returning({ id: providerAccounts.id });
  const [dst] = await handle.db
    .insert(providerAccounts)
    .values({ userId, providerId: 'gdrive', label: 'dst', authBlob: Buffer.from('x'), authMeta: {} })
    .returning({ id: providerAccounts.id });
  sourceAccountId = src!.id;
  destAccountId = dst!.id;
});

afterAll(async () => {
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

function makeEngine(source: FakeSourceProvider, dest: FakeDestProvider): TransferEngine {
  const registry = new FakeRegistry(
    new Map<string, CloudProvider>([
      [sourceAccountId, source],
      [destAccountId, dest],
    ]),
  );
  return new TransferEngine(config, handle.db, new LogService(handle.db, { level: 'silent' }), new EventService(handle.db), new ProgressBus(), createMetrics(), registry);
}

describe('transfer engine (fake providers)', () => {
  it('streams a multi-chunk file MEGA→Drive and verifies md5', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 1_000_000;
    const original = new Date('2019-03-04T05:06:07.000Z');
    source.addFile('f1', size, 11, original, 'a/b.bin'); // MEGA allows '/' in a name
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'straight',
        sourceAccountId,
        destAccountId,
        sourceSelection: [{ nodeId: 'f1', path: 'f1.bin', isFolder: false }],
        destFolderId: 'dest-root',
      });
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(jobId)).toBe('completed');

      const [file] = await handle.db.select().from(jobFiles).where(eq(jobFiles.jobId, jobId));
      expect(file?.state).toBe('completed');
      expect(file?.verified).toBe(true);

      const upload = [...dest.uploads.values()][0]!;
      expect(upload.received.length).toBe(size);
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 11)).digest('hex'),
      );
      expect(upload.name).toBe('a/b.bin');
      expect(upload.modified).toEqual(original);
      expect(dest.dateFixes).toEqual([]); // set with the upload, no extra request
    } finally {
      await engine.stop();
    }
  });

  it('resumes from committed_offset without re-uploading committed bytes', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 800_000;
    const committed = 300_000;
    const original = new Date('2020-01-02T03:04:05.000Z');
    source.addFile('f2', size, 22, original);

    // Simulate a mid-transfer restart: session already has the first `committed` bytes.
    const session = await dest.createUpload({ name: 'f2.bin', parentId: 'dest-root', size });
    dest.uploads.get(session.sessionUri)!.received = genBytes(size, 22).subarray(0, committed);

    const [job] = await handle.db
      .insert(jobs)
      .values({
        userId,
        name: 'resume',
        sourceAccountId,
        destAccountId,
        sourceSelection: [],
        destFolderId: 'dest-root',
        state: 'running',
        totalFiles: 1,
        totalBytes: size,
        startedAt: new Date(),
      })
      .returning({ id: jobs.id });
    const [file] = await handle.db
      .insert(jobFiles)
      .values({
        jobId: job!.id,
        state: 'pending',
        sourceNodeId: 'f2',
        sourcePath: 'f2.bin',
        destParentId: 'dest-root',
        sizeBytes: size,
        chunkSize: config.engine.chunkSize,
        committedOffset: committed,
      })
      .returning({ id: jobFiles.id });
    await handle.db.insert(uploadSessions).values({
      jobFileId: file!.id,
      providerId: 'gdrive',
      sessionUri: session.sessionUri,
      state: 'open',
      lastOffset: committed,
    });

    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      await poll(() => jobState(job!.id), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(job!.id)).toBe('completed');
      const upload = dest.uploads.get(session.sessionUri)!;
      expect(upload.received.length).toBe(size);
      // Full content matches — proves resumed bytes were correct and none were duplicated.
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 22)).digest('hex'),
      );
      // The session was opened without a date (older version), so it is corrected at the end.
      expect(upload.modified).toEqual(original);
      expect(dest.dateFixes).toEqual([upload.id]);
    } finally {
      await engine.stop();
    }
  });

  it('move mode deletes the source after a verified transfer', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 500_000;
    source.addFile('m1', size, 44);
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'move',
        sourceAccountId,
        destAccountId,
        sourceSelection: [{ nodeId: 'm1', path: 'm1.bin', isFolder: false }],
        destFolderId: 'dest-root',
        options: { operation: 'move' } as never,
      });
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(jobId)).toBe('completed');
      const upload = [...dest.uploads.values()][0]!;
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 44)).digest('hex'),
      );
      expect(source.deleted).toContain('m1'); // source removed after move
    } finally {
      await engine.stop();
    }
  });

  it('retries a transient 429 and still completes', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 600_000;
    source.addFile('f3', size, 33);
    dest.failAtOffset = 262_144; // fail once on the 2nd chunk

    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'retry',
        sourceAccountId,
        destAccountId,
        sourceSelection: [{ nodeId: 'f3', path: 'f3.bin', isFolder: false }],
        destFolderId: 'dest-root',
      });
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(jobId)).toBe('completed');
      const upload = [...dest.uploads.values()][0]!;
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 33)).digest('hex'),
      );
    } finally {
      await engine.stop();
    }
  });

  it('pauses at the destination daily cap and resumes after the window resets', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 300_000;
    source.addFile('cap1', size, 55);

    const capConfig = { ...config, engine: { ...config.engine, destDailyCapBytes: 500_000 } };
    const registry = new FakeRegistry(
      new Map<string, CloudProvider>([
        [sourceAccountId, source],
        [destAccountId, dest],
      ]),
    );
    const engine = new TransferEngine(
      capConfig,
      handle.db,
      new LogService(handle.db, { level: 'silent' }),
      new EventService(handle.db),
      new ProgressBus(),
      createMetrics(),
      registry,
    );

    // Pre-load the destination account just under the cap so the first chunk crosses it.
    await handle.db
      .update(providerAccounts)
      .set({ uploaded24h: 400_000, uploaded24hResetAt: new Date(Date.now() + 24 * 3600 * 1000) })
      .where(eq(providerAccounts.id, destAccountId));

    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'cap',
        sourceAccountId,
        destAccountId,
        sourceSelection: [{ nodeId: 'cap1', path: 'cap1.bin', isFolder: false }],
        destFolderId: 'dest-root',
      });
      // Crosses the cap on the first chunk, so it must not complete yet.
      await new Promise((r) => setTimeout(r, 1500));
      expect(await jobState(jobId)).not.toBe('completed');
      const [acct] = await handle.db.select().from(providerAccounts).where(eq(providerAccounts.id, destAccountId));
      expect(Number(acct!.uploaded24h)).toBeGreaterThanOrEqual(500_000);

      // Simulate the 24h window elapsing; the engine resets the counter and resumes.
      await handle.db
        .update(providerAccounts)
        .set({ uploaded24hResetAt: new Date(Date.now() - 3600 * 1000) })
        .where(eq(providerAccounts.id, destAccountId));
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed', 20_000);
      expect(await jobState(jobId)).toBe('completed');

      const upload = [...dest.uploads.values()][0]!;
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 55)).digest('hex'),
      );
    } finally {
      await engine.stop();
    }
  });
});

describe('folder tree and large jobs', () => {
  async function run(source: FakeSourceProvider, dest: FakeDestProvider, options: Record<string, unknown> = {}, nodeId = 'root') {
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'tree',
        sourceAccountId,
        destAccountId,
        sourceSelection: [{ nodeId, path: 'Root', isFolder: true }],
        destFolderId: 'D',
        options,
      });
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed', 60_000);
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, jobId));
      return job!;
    } finally {
      await engine.stop();
    }
  }

  /** Root/{a.txt, A/{same.txt, deep/same.txt}, B/same.txt, "x/y"/1.txt, Empty/} */
  function tree(): FakeSourceProvider {
    const s = new FakeSourceProvider();
    s.addFolder('root', 'Root');
    s.addFolder('A', 'A', 'root');
    s.addFolder('deep', 'deep', 'A');
    s.addFolder('B', 'B', 'root');
    s.addFolder('slash', 'x/y', 'root');
    s.addFolder('empty', 'Empty', 'root');
    const put = (id: string, folder: string, name: string, size: number) => {
      s.addFile(id, size, 1, undefined, name);
      s.place(id, folder);
    };
    put('t1', 'root', 'a.txt', 10);
    put('t2', 'A', 'same.txt', 20);
    put('t3', 'deep', 'same.txt', 30);
    put('t4', 'B', 'same.txt', 40);
    put('t5', 'slash', '1.txt', 50);
    return s;
  }
  const TREE = ['Root/A/deep/same.txt', 'Root/A/same.txt', 'Root/B/same.txt', 'Root/a.txt', 'Root/x/y/1.txt'];
  const folderNames = (d: FakeDestProvider) => [...d.folders.values()].map((f) => f.name).sort();

  it('recreates the tree with each folder made once, also when a reply is lost', async () => {
    const dest = new FakeDestProvider();
    dest.failCreateFolder = 2;
    expect((await run(tree(), dest)).state).toBe('completed');
    expect(dest.tree('D')).toEqual([...TREE].sort());
    expect(folderNames(dest)).toEqual(['A', 'B', 'Empty', 'Root', 'deep', 'x/y']);
  });

  it('a second run reuses the folders and skips only what is there', async () => {
    const dest = new FakeDestProvider();
    await run(tree(), dest);
    const source = tree();
    source.addFile('t6', 60, 1, undefined, 'a.txt'); // same name as Root/a.txt, other folder
    source.place('t6', 'B');
    const job = await run(source, dest, { conflictPolicy: 'skip' });
    expect([job.state, job.completedFiles, job.skippedFiles]).toEqual(['completed', 1, 5]);
    expect(dest.tree('D')).toEqual([...TREE, 'Root/B/a.txt'].sort());
    expect(folderNames(dest)).toEqual(['A', 'B', 'Empty', 'Root', 'deep', 'x/y']);
  });

  it('overwrite trashes only the old copy in the same folder', async () => {
    const dest = new FakeDestProvider();
    dest.folders.set('folder-R', { name: 'Root', parentId: 'D' });
    dest.folders.set('folder-B', { name: 'B', parentId: 'folder-R' });
    dest.addExisting('old-B', 'folder-B', 'same.txt', 7);
    dest.addExisting('old-case', 'folder-B', 'SAME.txt', 7);
    dest.addExisting('old-top', 'D', 'same.txt', 7);
    expect((await run(tree(), dest, { conflictPolicy: 'overwrite' })).state).toBe('completed');
    expect(dest.trashed).toEqual(['old-B']);
    expect(dest.tree('D')).toEqual([...TREE, 'Root/B/SAME.txt', 'same.txt'].sort());
  });

  it('keeps every file when one folder holds the same name many times', async () => {
    for (const conflictPolicy of ['skip', 'skip_if_same_size', 'overwrite', 'rename']) {
      const source = new FakeSourceProvider();
      source.addFolder('root', 'Root');
      for (let i = 0; i < 10; i++) source.addFile(`s${i}`, 100 + i, i, undefined, 'same.txt');
      const dest = new FakeDestProvider();
      const job = await run(source, dest, { conflictPolicy });
      expect([job.state, job.completedFiles]).toEqual(['completed', 10]);
      expect(dest.tree('D')).toHaveLength(10);
      expect(new Set(dest.tree('D')).size).toBe(conflictPolicy === 'rename' ? 10 : 1);
      expect(dest.trashed).toEqual([]);
    }
  });

  it('keeps the old file when the new upload fails', async () => {
    const source = tree();
    source.downloadStream = () => Promise.reject(new Error('broken'));
    const dest = new FakeDestProvider();
    dest.folders.set('folder-R', { name: 'Root', parentId: 'D' });
    dest.addExisting('old', 'folder-R', 'a.txt', 7);
    expect((await run(source, dest, { conflictPolicy: 'overwrite' })).state).toBe('failed');
    expect(dest.trashed).toEqual([]);
  });

  it('recreates a folder that is deleted while the job runs', async () => {
    const dest = new FakeDestProvider();
    const create = dest.createUpload.bind(dest);
    let removed = false;
    dest.createUpload = (meta) => {
      const b = [...dest.folders].find(([, f]) => f.name === 'B');
      if (!removed && b && meta.parentId === b[0]) {
        removed = true;
        dest.folders.delete(b[0]);
      }
      return create(meta);
    };
    expect((await run(tree(), dest)).state).toBe('completed');
    expect(removed).toBe(true);
    expect(dest.tree('D')).toEqual([...TREE].sort());
  });

  it('fails instead of retrying forever when the chosen folder is gone', async () => {
    const dest = new FakeDestProvider();
    dest.rootGone = true;
    const job = await run(tree(), dest);
    expect([job.state, job.failedFiles]).toEqual(['failed', 5]);
  });

  it('plans a job of 20,000 files', async () => {
    const source = new FakeSourceProvider();
    source.addFolder('root', 'Root');
    for (let i = 0; i < 20_000; i++) source.addFile(`n${i}`, 1, 1, undefined, `${i}.txt`);
    const dest = new FakeDestProvider();
    const engine = makeEngine(source, dest); // not started: planning only
    const jobId = await engine.createJob({
      userId,
      name: 'many',
      sourceAccountId,
      destAccountId,
      sourceSelection: [{ nodeId: 'root', path: 'Root', isFolder: true }],
      destFolderId: 'D',
    });
    await poll(() => jobState(jobId), (s) => s === 'running' || s === 'failed', 60_000);
    const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect([job!.state, job!.totalFiles]).toEqual(['running', 20_000]);
    expect(await handle.db.$count(jobFiles, eq(jobFiles.jobId, jobId))).toBe(20_000);
    await handle.db.delete(jobs).where(eq(jobs.id, jobId));
  });
});
