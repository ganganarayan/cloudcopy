import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import type { WsServerEvent } from '@cloudcopy/shared';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobFiles, jobs, providerAccounts, settings, users } from '../src/db/schema.js';
import { TransferEngine } from '../src/engine/engine.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { listenSignals, sendSignals, type NewsSignal } from '../src/realtime/signals.js';
import { EventService } from '../src/services/event.service.js';
import { LogService } from '../src/services/log.service.js';
import { SettingsService } from '../src/services/settings.service.js';
import { TrafficGuard } from '../src/services/traffic-guard.service.js';
import { TransferServers, type TransferServer } from '../src/services/transfer-servers.service.js';
import { startWorker } from '../src/worker.js';
import { FakeDestProvider, FakeRegistry, FakeSourceProvider } from './fakes.js';

const PORT = 54351;
const load = () =>
  loadConfig({
    DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
    CREDENTIALS_KEY: randomBytes(32).toString('base64'),
    LOG_LEVEL: 'silent',
    ENGINE_CHUNK_SIZE: '262144',
  } as NodeJS.ProcessEnv);

let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let userId: string;
let from: string;
let to: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-servers-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(load().DATABASE_URL);
  await runMigrations(handle.db);
  await seedProviders(handle.db);
  const [u] = await handle.db.insert(users).values({ googleSub: 't', email: 't@t.co', role: 'user' }).returning({ id: users.id });
  userId = u!.id;
  const add = async (providerId: string) =>
    (await handle.db.insert(providerAccounts).values({ userId, providerId, label: providerId, authBlob: Buffer.from('x'), authMeta: {} }).returning({ id: providerAccounts.id }))[0]!.id;
  from = await add('mega');
  to = await add('gdrive');
});

afterAll(async () => {
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() - start > 15_000) throw new Error(`waited too long for: ${what}, got ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const state = async (id: string) => (await handle.db.select({ s: jobs.state }).from(jobs).where(eq(jobs.id, id)))[0]!.s;

/** Uploads a little slower, so there is time to stop a transfer. */
class SlowDest extends FakeDestProvider {
  override async uploadChunk(...a: Parameters<FakeDestProvider['uploadChunk']>) {
    await new Promise((r) => setTimeout(r, 150));
    return super.uploadChunk(...a);
  }
}

/** The app as it runs on Railway. Its registry is empty: touching an account would fail the test. */
function makeApp(lostMessages = false) {
  const bus = new ProgressBus();
  const events = new EventService(handle.db);
  const seen: WsServerEvent[] = [];
  const told: string[] = [];
  bus.subscribe((e) => seen.push(e));
  events.onEvent((e) => told.push(e.type));
  const engine = new TransferEngine(load(), handle.db, new LogService(handle.db, { level: 'silent' }), events, bus, createMetrics(), new FakeRegistry(new Map()), {
    kind: 'app',
    tell: (s) => void (lostMessages || sendSignals(handle.db, 'work', [s])),
  });
  const stop = listenSignals<NewsSignal>(load().DATABASE_URL, 'news', (n) => {
    if (n.k === 'bus') bus.publish(n.event);
    else if (n.k === 'live') engine.heard(n.server, n.jobs);
    else events.deliver({ ...n.event, createdAt: new Date(n.event.createdAt) });
  });
  return { engine, seen, told, stop };
}

async function makeServer(name: TransferServer, source: FakeSourceProvider, dest: FakeDestProvider) {
  const config = load();
  const log = new LogService(handle.db, { level: 'silent' });
  const bus = new ProgressBus();
  const events = new EventService(handle.db);
  const registry = new FakeRegistry(new Map<string, FakeSourceProvider | FakeDestProvider>([[from, source], [to, dest]]));
  const engine = new TransferEngine(config, handle.db, log, events, bus, createMetrics(), registry, { kind: 'server', name });
  const stop = await startWorker(name, { config, db: handle.db, log, events, bus, engine, settings: new SettingsService(config, handle.db) });
  return { engine, stop };
}

const order = (engine: TransferEngine, server: TransferServer, nodeId = 'f') =>
  engine.createJob({ userId, name: nodeId, server, sourceAccountId: from, destAccountId: to, sourceSelection: [{ nodeId, path: `${nodeId}.bin`, isFolder: false }], destFolderId: 'root' });

describe('transfer servers behind one app', () => {
  it('runs a transfer on the chosen server only, and the app hears how it goes', async () => {
    const source = new FakeSourceProvider();
    source.addFile('f', 1_500_000);
    const googleDest = new FakeDestProvider();
    const oracleDest = new SlowDest();
    const app = makeApp();
    const google = await makeServer('google', source, googleDest);
    const oracle = await makeServer('oracle', source, oracleDest);
    try {
      const kinds = (await new TransferServers(handle.db).list()).filter((s) => s.online).map((s) => s.kind);
      expect(kinds).toEqual(['google', 'oracle']);

      const id = await order(app.engine, 'oracle');
      await until(() => state(id), (s) => s === 'completed', 'the transfer');
      expect(oracleDest.tree('root')).toHaveLength(1);
      expect(googleDest.calls).toEqual([]);
      await until(() => app.told, (t) => t.includes('JobCompleted'), 'the app to hear the end');
      expect(app.seen).toContainEqual(expect.objectContaining({ t: 'job.state', jobId: id, state: 'completed' }));
      expect(app.told.filter((t) => t === 'JobCompleted')).toHaveLength(1);
    } finally {
      await Promise.all([app.stop(), google.stop(), oracle.stop()]);
    }
  });

  it.each([
    ['with messages', false],
    ['when every message gets lost', true],
  ])('pauses, resumes and cancels from the app %s', async (_, lost) => {
    const source = new FakeSourceProvider();
    source.addFile('f', 6_000_000);
    const app = makeApp(lost);
    const server = await makeServer('google', source, new SlowDest());
    try {
      const id = await order(app.engine, 'google');
      const busy = () => until(() => server.engine.liveJobs()[id]?.activeFiles ?? 0, (n) => n === 1, 'the file to be on its way');
      const idle = () => until(() => Object.keys(server.engine.liveJobs()).length, (n) => n === 0, 'the file to stop');
      await busy();
      await until(() => app.engine.live(id).activeFiles, (n) => n === 1, 'the app to know the speed');
      await app.engine.pause(id);
      await idle();
      const [file] = await handle.db.select().from(jobFiles).where(eq(jobFiles.jobId, id));
      expect(file!.state).toBe('pending');
      await app.engine.resume(id);
      await busy();
      await app.engine.cancel(id);
      await idle();
      expect(await state(id)).toBe('cancelled');
    } finally {
      await Promise.all([app.stop(), server.stop()]);
    }
  });

  it('counts traffic by month, through restarts and a new month', async () => {
    let bytes = 100e9;
    let now = new Date('2026-12-31T10:00:00Z');
    const guard = () => new TrafficGuard(handle.db, async () => bytes, () => now);
    const first = guard();
    await first.measure();
    bytes = 150e9;
    await first.measure();
    expect(await first.view()).toMatchObject({ month: '2026-12', usedGb: 150, reached: false });
    bytes = 10e9; // the container started again: its counter too
    const second = guard();
    await second.measure();
    expect((await second.view()).usedGb).toBe(160);
    await second.saveLimit(160, userId);
    expect((await second.view()).reached).toBe(true);
    now = new Date('2027-01-01T00:00:00Z');
    expect(await second.view()).toMatchObject({ month: '2027-01', usedGb: 0, reached: false });
    await handle.db.delete(settings);
  });

  it('hands the transfers of Hostinger to Google at the monthly limit', async () => {
    const source = new FakeSourceProvider();
    source.addFile('f', 300_000);
    const dest = new FakeDestProvider();
    const never = new FakeDestProvider();
    const app = makeApp();
    await new TrafficGuard(handle.db).saveLimit(0, userId); // any traffic is over it
    const id = await order(app.engine, 'hostinger');
    const hostinger = await makeServer('hostinger', source, never);
    const google = await makeServer('google', source, dest);
    try {
      expect(await new TransferServers(handle.db).place('hostinger', {})).toEqual({ server: 'google' });
      await until(() => state(id), (s) => s === 'completed', 'the transfer on Google');
      expect(never.calls).toEqual([]);
      expect(dest.tree('root')).toHaveLength(1);
    } finally {
      await Promise.all([app.stop(), hostinger.stop(), google.stop()]);
      await handle.db.delete(settings);
    }
  });

  it('keeps a transfer for a server that is away, and puts half-done work back in line', async () => {
    const source = new FakeSourceProvider();
    source.addFile('f', 300_000);
    const app = makeApp();
    const id = await order(app.engine, 'oracle');
    await new Promise((r) => setTimeout(r, 300));
    expect(await state(id)).toBe('queued');

    const dest = new FakeDestProvider();
    const server = await makeServer('oracle', source, dest);
    try {
      await until(() => state(id), (s) => s === 'completed', 'the waiting transfer');
      // As if the connection to the database broke while the file was under way.
      const old = new Date(Date.now() - 10 * 60_000);
      await handle.db.update(jobFiles).set({ state: 'uploading', claimHeartbeatAt: old }).where(eq(jobFiles.jobId, id));
      await handle.db.update(jobs).set({ state: 'running' }).where(eq(jobs.id, id));
      (server.engine as unknown as { tidiedAt: number }).tidiedAt = 0;
      await until(() => state(id), (s) => s === 'completed', 'the repair');
    } finally {
      await Promise.all([app.stop(), server.stop()]);
    }
  });
});
