import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import { ProviderError, type CloudProvider } from '@cloudcopy/provider-sdk';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobFiles, jobs, providerAccounts, uploadSessions, uploadUsage, users } from '../src/db/schema.js';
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

  const [u] = await handle.db.insert(users).values({ googleSub: 'test', email: 'test@t.co', role: 'user' }).returning({ id: users.id });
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

  it('ask: copies the rest, then does what the user chooses for each file', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const names = ['new', 'skip', 'replace', 'both'];
    names.forEach((n, i) => {
      source.addFile(`ask-${n}`, 1000, i, undefined, `${n}.bin`);
      if (n !== 'new') dest.addExisting(`old-${n}`, 'dest-root', `${n}.bin`, 10);
    });
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'ask',
        sourceAccountId,
        destAccountId,
        destFolderId: 'dest-root',
        options: { conflictPolicy: 'ask' },
        sourceSelection: names.map((n) => ({ nodeId: `ask-${n}`, path: `${n}.bin`, isFolder: false })),
      });
      const files = () => handle.db.select().from(jobFiles).where(eq(jobFiles.jobId, jobId));
      const find = async (n: string) => (await files()).find((f) => f.sourceNodeId === `ask-${n}`);
      await poll(() => find('new'), (f) => f?.state === 'completed');
      expect((await files()).filter((f) => f.conflict && f.state === 'pending').length).toBe(3);
      await engine.resumeFile((await find('skip'))!.id); // "resume" is not an answer
      expect((await find('skip'))!.paused).toBe(true);
      expect(await jobState(jobId)).toBe('running');

      expect(await engine.resolveConflicts(jobId, 'replace', (await find('replace'))!.id)).toBe(1);
      expect(await engine.resolveConflicts(jobId, 'rename', (await find('both'))!.id)).toBe(1);
      expect(await engine.resolveConflicts(jobId, 'skip')).toBe(1);
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(jobId)).toBe('completed');
      expect(dest.tree('dest-root')).toEqual(['both (1).bin', 'both.bin', 'new.bin', 'replace.bin', 'skip.bin']);
      expect(dest.trashed).toEqual(['old-replace']);
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, jobId));
      expect(job).toMatchObject({ totalFiles: 3, totalBytes: 3000, skippedFiles: 1, completedFiles: 3 });
    } finally {
      await engine.stop();
    }
  });

  const start = (engine: TransferEngine, name: string, ids: string[], isFolder = false) =>
    engine.createJob({
      userId, name, sourceAccountId, destAccountId, destFolderId: 'dest-root',
      sourceSelection: ids.map((id) => ({ nodeId: id, path: id, isFolder: isFolder && id.startsWith('dir') })),
    });
  const jobRow = (id: string) => handle.db.select().from(jobs).where(eq(jobs.id, id)).then((r) => r[0]!);
  const ended = (id: string) => poll(() => jobRow(id), (j) => ['completed', 'failed', 'cancelled'].includes(j.state));

  it('counts every byte once, also when the destination loses an upload half way', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    source.addFile('count-small', 1000, 1);
    source.addFile('count-big', 1_000_000, 2);
    const upload = dest.uploadChunk.bind(dest);
    let lost = false;
    dest.uploadChunk = (session, buf, offset, total) => {
      if (!lost && offset > 300_000) {
        lost = true;
        dest.uploads.delete(session.sessionUri);
      }
      return upload(session, buf, offset, total);
    };
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const job = await ended(await start(engine, 'count', ['count-small', 'count-big']));
      expect(lost).toBe(true);
      expect(job).toMatchObject({ state: 'completed', totalBytes: 1_001_000, transferredBytes: 1_001_000, completedFiles: 2 });
      expect(job.uploadedBytes).toBeGreaterThanOrEqual(1_001_000);
      expect(job.downloadedBytes).toBeGreaterThanOrEqual(1_001_000);
    } finally {
      await engine.stop();
    }
  });

  it('gives up on a destination that loses every upload', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    source.addFile('lost', 600_000, 1);
    dest.uploadChunk = () => Promise.reject(new ProviderError('session_expired', 'gone again'));
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      expect(await ended(await start(engine, 'lost', ['lost']))).toMatchObject({ state: 'failed', failedFiles: 1 });
    } finally {
      await engine.stop();
    }
  });

  it('shows a live speed, and cancel stops the file that is on its way', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    source.addFile('slow', 20 * 262_144, 1);
    const upload = dest.uploadChunk.bind(dest);
    dest.uploadChunk = async (...a) => {
      await new Promise((r) => setTimeout(r, 150));
      return upload(...a);
    };
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const id = await start(engine, 'slow', ['slow']);
      await poll(() => jobRow(id), (j) => j.transferredBytes > 300_000);
      expect(engine.live(id)).toMatchObject({ activeFiles: 1 });
      expect(engine.live(id).speedBps).toBeGreaterThan(0);
      await engine.cancel(id);
      await poll(async () => engine.live(id), (l) => l.activeFiles === 0);
      const job = await jobRow(id);
      expect(job.state).toBe('cancelled');
      expect(job.finishedAt).not.toBeNull();
      expect(job.transferredBytes).toBeLessThan(job.totalBytes);
      expect(dest.tree('dest-root')).toEqual([]);
      expect(engine.live(id)).toMatchObject({ speedBps: 0, activeFiles: 0 });
    } finally {
      await engine.stop();
    }
  });

  it('continues a job that was stopped while its files were being listed', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    source.addFile('listed', 1000, 1);
    const [job] = await handle.db
      .insert(jobs)
      .values({
        userId, name: 'stopped early', sourceAccountId, destAccountId, destFolderId: 'dest-root', state: 'scanning',
        sourceSelection: [{ nodeId: 'listed', path: 'listed', isFolder: false }],
      })
      .returning({ id: jobs.id });
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      expect(await ended(job!.id)).toMatchObject({ state: 'completed', completedFiles: 1 });
    } finally {
      await engine.stop();
    }
  });

  it('copies a file once when its folder is selected too, and skips what is not a file', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    source.addFolder('dir-a', 'A', 'top');
    source.addFile('in-a', 1000, 1);
    source.addFile('doc', 0, 1);
    source.place('in-a', 'dir-a');
    source.place('doc', 'dir-a');
    source.unavailable.add('doc');
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const job = await ended(await start(engine, 'both', ['in-a', 'dir-a'], true));
      expect(job).toMatchObject({ state: 'completed', completedFiles: 1, skippedFiles: 1 });
      expect(dest.tree('dest-root')).toEqual(['A/in-a.bin']);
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

  it('starts the file again on a new session when Google refuses the old one but takes new uploads', async () => {
    const source = new FakeSourceProvider();
    const dest = new FakeDestProvider();
    const size = 600_000;
    source.addFile('f9', size, 29);
    const old = await dest.createUpload({ name: 'f9.bin', parentId: 'dest-root', size });
    dest.uploads.get(old.sessionUri)!.received = genBytes(size, 29).subarray(0, 200_000);
    dest.refusedSessions.add(old.sessionUri);

    const [job] = await handle.db
      .insert(jobs)
      .values({ userId, name: 'refused session', sourceAccountId, destAccountId, sourceSelection: [], destFolderId: 'dest-root', state: 'running', totalFiles: 1, totalBytes: size, startedAt: new Date() })
      .returning({ id: jobs.id });
    const [file] = await handle.db
      .insert(jobFiles)
      .values({ jobId: job!.id, state: 'pending', sourceNodeId: 'f9', sourcePath: 'f9.bin', destParentId: 'dest-root', sizeBytes: size, chunkSize: config.engine.chunkSize, committedOffset: 200_000 })
      .returning({ id: jobFiles.id });
    await handle.db.insert(uploadSessions).values({ jobFileId: file!.id, providerId: 'gdrive', sessionUri: old.sessionUri, state: 'open', lastOffset: 200_000 });

    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      await poll(() => jobState(job!.id), (s) => s === 'completed' || s === 'failed');
      expect(await jobState(job!.id)).toBe('completed');
      const fresh = [...dest.uploads.entries()].find(([uri]) => uri !== old.sessionUri)![1];
      expect(createHash('md5').update(fresh.received).digest('hex')).toBe(createHash('md5').update(genBytes(size, 29)).digest('hex'));
      // The refused session got nothing more; the file went in whole on the new one.
      expect(dest.uploads.get(old.sessionUri)!.received.length).toBe(200_000);
      const sessions = await handle.db.select().from(uploadSessions).where(eq(uploadSessions.jobFileId, file!.id));
      expect(sessions).toHaveLength(2);
    } finally {
      await engine.stop();
    }
  });

  it('starts no file past the daily cap, counted over a rolling 24 hours, and goes on as old uploads drop out', async () => {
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

    // 400 KB went in an hour ago: a file of 300 KB would pass the 500 KB cap, so it waits.
    await handle.db.delete(uploadUsage);
    const [earlier] = await handle.db
      .insert(uploadUsage)
      .values({ accountId: destAccountId, bytes: 400_000, at: new Date(Date.now() - 3600_000) })
      .returning({ id: uploadUsage.id });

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
      await new Promise((r) => setTimeout(r, 1500));
      expect(await jobState(jobId)).not.toBe('completed');
      expect(dest.uploads.size).toBe(0);

      // A fixed window would have reset here; the rolling one waits until those bytes are 24 hours old.
      await handle.db
        .update(uploadUsage)
        .set({ at: new Date(Date.now() - 25 * 3600_000) })
        .where(eq(uploadUsage.id, earlier!.id));
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed', 20_000);
      expect(await jobState(jobId)).toBe('completed');

      const upload = [...dest.uploads.values()][0]!;
      expect(createHash('md5').update(upload.received).digest('hex')).toBe(
        createHash('md5').update(genBytes(size, 55)).digest('hex'),
      );
      // Its bytes are counted in the rolling window.
      const [acct] = await handle.db.select().from(providerAccounts).where(eq(providerAccounts.id, destAccountId));
      expect(Number(acct!.uploaded24h)).toBe(size);
    } finally {
      await engine.stop();
      await handle.db.delete(uploadUsage);
    }
  });

});

describe('original folder dates', () => {
  const D = (n: number) => new Date(Date.UTC(2015, n, 2, 3, 4, 5));
  function dated(): FakeSourceProvider {
    const s = new FakeSourceProvider();
    s.addFolder('root', 'Root', '', D(1));
    s.addFolder('A', 'A', 'root', D(2));
    s.addFolder('deep', 'deep', 'A', D(3));
    s.addFolder('empty', 'Empty', 'root', D(4));
    s.addFolder('undated', 'Undated', 'root');
    s.addFile('f1', 1000, 1, D(5));
    s.place('f1', 'deep');
    s.addFile('f2', 1000, 2, D(6));
    s.place('f2', 'undated');
    return s;
  }
  const expectDates = async (dest: FakeDestProvider) => {
    const wanted = { Root: D(1), A: D(2), deep: D(3), Empty: D(4) };
    await poll(
      async () => Object.entries(wanted).every(([name, d]) => dest.folderDate(name) === d.toISOString()),
      Boolean,
    );
  };
  const create = (engine: TransferEngine) =>
    engine.createJob({
      userId, name: 'dates', sourceAccountId, destAccountId,
      sourceSelection: [{ nodeId: 'root', path: 'Root', isFolder: true }], destFolderId: 'D',
    });

  it('keeps the date of every folder, also on a second run that copies nothing', async () => {
    const dest = new FakeDestProvider();
    const engine = makeEngine(dated(), dest);
    await engine.start();
    try {
      await create(engine);
      await expectDates(dest);
      for (const f of dest.folders.values()) f.modified = new Date();
      await create(engine);
      await expectDates(dest);
      expect(dest.folders.size).toBe(5);
    } finally {
      await engine.stop();
    }
  });

  it('finishes the job when dates cannot be set, and sets them at the next start', async () => {
    const dest = new FakeDestProvider();
    dest.failFolderDates = true;
    const source = dated();
    const first = makeEngine(source, dest);
    await first.start();
    const id = await create(first);
    await poll(() => jobState(id), (s) => s === 'completed');
    await first.stop();
    dest.failFolderDates = false;
    const second = makeEngine(source, dest);
    await second.start();
    try {
      await expectDates(dest);
    } finally {
      await second.stop();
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

describe('lost connections and damaged copies', () => {
  const SIZE = 1_000_000;
  async function run(source: FakeSourceProvider, dest: FakeDestProvider, ids: string[], options: Record<string, unknown> = {}) {
    const engine = makeEngine(source, dest);
    await engine.start();
    try {
      const jobId = await engine.createJob({
        userId,
        name: 'net',
        sourceAccountId,
        destAccountId,
        sourceSelection: ids.map((id) => ({ nodeId: id, path: `${id}.bin`, isFolder: false })),
        destFolderId: 'D',
        options,
      });
      await poll(() => jobState(jobId), (s) => s === 'completed' || s === 'failed', 60_000);
      const files = await handle.db.select().from(jobFiles).where(eq(jobFiles.jobId, jobId));
      return { state: await jobState(jobId), files };
    } finally {
      await engine.stop();
    }
  }
  const content = (d: FakeDestProvider) => [...d.uploads.values()].filter((u) => u.done).map((u) => u.received);

  it('continues correctly after lost replies and partly stored chunks', async () => {
    const source = new FakeSourceProvider();
    source.addFile('n1', SIZE, 3);
    const dest = new FakeDestProvider();
    dest.lostReplies = 2;
    dest.partialChunks = 1;
    const r = await run(source, dest, ['n1'], { operation: 'move' });
    expect(r.state).toBe('completed');
    expect(content(dest)).toHaveLength(1);
    expect(content(dest)[0]!.equals(genBytes(SIZE, 3))).toBe(true);
    expect(source.deleted).toEqual(['n1']); // checksum known and equal
  });

  it('asks for the checksum when the very last reply is lost', async () => {
    const source = new FakeSourceProvider();
    source.addFile('n2', 1000, 4);
    const dest = new FakeDestProvider();
    dest.lostReplies = 1;
    const r = await run(source, dest, ['n2'], { operation: 'move' });
    expect(r.state).toBe('completed');
    expect(content(dest)).toHaveLength(1);
    expect(source.deleted).toEqual(['n2']);
  });

  it('an outage longer than all retries fails no file and uses up no attempts', async () => {
    const source = new FakeSourceProvider();
    const ids = Array.from({ length: 12 }, (_, i) => `o${i}`);
    ids.forEach((id, i) => source.addFile(id, 1000, i));
    const dest = new FakeDestProvider();
    dest.offline = 40; // 4 files at a time, 6 tries each: more than one round for every file
    const r = await run(source, dest, ids);
    expect(r.state).toBe('completed');
    expect(r.files.every((f) => f.state === 'completed' && f.attempt === 1 && f.error === null)).toBe(true);
    expect(content(dest)).toHaveLength(12);
  });

  it('keeps the checkpoint when the connection is down while resuming', async () => {
    const source = new FakeSourceProvider();
    source.addFile('n3', SIZE, 5);
    const down = source.downloadStream.bind(source);
    const starts: number[] = [];
    const dest = new FakeDestProvider();
    source.downloadStream = async (id, range) => {
      starts.push(range?.start ?? 0);
      const s = await down(id, range);
      if (starts.length > 1) return s;
      const { Readable } = await import('node:stream');
      return Readable.from(
        (async function* () {
          let n = 0;
          for await (const c of s) {
            yield c;
            if ((n += (c as Buffer).length) > 600_000) {
              dest.offline = 8;
              throw new ProviderError('network', 'MEGA connection lost');
            }
          }
        })(),
      );
    };
    const r = await run(source, dest, ['n3'], { operation: 'move' });
    expect(r.state).toBe('completed');
    // Resumed from a checkpoint, not from the start. Which one depends on how far the
    // download had read ahead when the connection went down.
    expect(starts).toHaveLength(2);
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThan(0);
    expect(starts[1]! % 262_144).toBe(0);
    expect(content(dest)[0]!.equals(genBytes(SIZE, 5))).toBe(true);
    expect(source.deleted).toEqual([]); // resumed, so no checksum of the whole file: source kept
  });

  it('counts a send tried again against the daily cap, as Google counts every byte it gets', async () => {
    await handle.db.delete(uploadUsage);
    const source = new FakeSourceProvider();
    source.addFile('again1', 300_000, 56);
    const dest = new FakeDestProvider();
    dest.partialChunks = 1; // Drive keeps half of a piece: the rest is sent again
    try {
      const r = await run(source, dest, ['again1']);
      expect(r.state).toBe('completed');
      const [acct] = await handle.db.select().from(providerAccounts).where(eq(providerAccounts.id, destAccountId));
      expect(Number(acct!.uploaded24h)).toBeGreaterThan(300_000);
    } finally {
      await handle.db.delete(uploadUsage);
    }
  });

  it('replaces a damaged copy, and never deletes the source for one', async () => {
    const source = new FakeSourceProvider();
    source.addFile('c1', 1000, 6);
    const once = new FakeDestProvider();
    once.corrupt = 1;
    expect((await run(source, once, ['c1'])).state).toBe('completed');
    expect(once.trashed).toEqual(['drive-1']);
    expect(content(once)[0]!.equals(genBytes(1000, 6))).toBe(true);

    const always = new FakeDestProvider();
    always.corrupt = 99;
    const r = await run(source, always, ['c1'], { operation: 'move' });
    expect(r.state).toBe('failed');
    expect(r.files[0]!.error).toContain('Checksum mismatch');
    expect(content(always)).toHaveLength(0);
    expect(source.deleted).toEqual([]);
  });
});
