import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { and, eq } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobFiles, jobs, providerAccounts, users } from '../src/db/schema.js';
import { TransferEngine } from '../src/engine/engine.js';
import { bandOf, inBand, nearness, type RouteBands, type SplitRoute } from '../src/engine/route-bands.js';
import type { TransferServer } from '../src/services/transfer-servers.service.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { cfChecksum, CF_CPU_ERROR, CF_FREE_MD5_MAX } from '../src/services/cloudflare.service.js';
import { EventService } from '../src/services/event.service.js';
import { LogService } from '../src/services/log.service.js';
import { routeCards } from '../src/services/route-view.js';
import { FakeRegistry } from './fakes.js';

const BANDS: RouteBands = { smallBytes: 100, bigBytes: 1000 };

describe('size bands', () => {
  it('gives each size to one route, and to two without Cloudflare', () => {
    const owner = (size: number, cf: boolean) => (['cloudflare', 'oracle', 'google'] as SplitRoute[]).filter((r) => (r !== 'cloudflare' || cf) && inBand(r, size, BANDS, cf));
    expect(owner(1, true)).toEqual(['cloudflare']);
    expect(owner(100, true)).toEqual(['cloudflare']);
    expect(owner(101, true)).toEqual(['oracle']);
    expect(owner(1000, true)).toEqual(['oracle']);
    expect(owner(1001, true)).toEqual(['google']);
    expect(owner(1, false)).toEqual(['oracle']);
    expect(owner(5000, false)).toEqual(['google']);
    expect(bandOf('oracle', BANDS, true)).toEqual({ above: 100, atMost: 1000 });
  });

  it('orders what is left by nearness: Google largest, Cloudflare smallest, Oracle nearest its band', () => {
    const sizes = [10, 90, 500, 2000, 9000];
    const by = (r: SplitRoute) => [...sizes].sort((a, b) => nearness(r, a, BANDS, true) - nearness(r, b, BANDS, true));
    expect(by('google')).toEqual([9000, 2000, 500, 90, 10]);
    expect(by('cloudflare')).toEqual([10, 90, 500, 2000, 9000]);
    expect(by('oracle')).toEqual([500, 90, 10, 2000, 9000]);
  });

  it('checks small files by MD5 on the free plan, every file on the paid one, none resumed', () => {
    expect(cfChecksum('free', CF_FREE_MD5_MAX, 0)).toBe(true);
    expect(cfChecksum('free', CF_FREE_MD5_MAX + 1, 0)).toBe(false);
    expect(cfChecksum('paid', 10 * CF_FREE_MD5_MAX, 0)).toBe(true);
    expect(cfChecksum('paid', 10 * CF_FREE_MD5_MAX, 4096)).toBe(false);
  });
});

describe('route-wise view', () => {
  const counts = [
    { route: 'google', completedFiles: 2, failedFiles: 0, activeFiles: 1, transferredBytes: 5000 },
    { route: 'cloudflare', completedFiles: 40, failedFiles: 1, activeFiles: 0, transferredBytes: 900 },
  ];
  it('shows one card per route with its own figures and state', () => {
    const cards = routeCards({
      jobState: 'running',
      cloudflareTakesPart: true,
      counts,
      live: { google: { speedBps: 12_000_000, activeFiles: 1 } },
      limitUntil: null,
    });
    expect(cards.map((c) => [c.route, c.state, c.speedBps, c.completedFiles, c.transferredBytes])).toEqual([
      ['google', 'Running', 12_000_000, 2, 5000],
      ['oracle', 'Waiting', 0, 0, 0],
      ['cloudflare', 'Waiting', 0, 40, 900],
    ]);
    expect(cards[2]!.failedFiles).toBe(1);
  });

  it('leaves Cloudflare out when it takes no part, and shows the daily limit on every idle route', () => {
    const cards = routeCards({ jobState: 'running', cloudflareTakesPart: false, counts, live: {}, limitUntil: '2026-12-24T00:00:00.000Z' });
    expect(cards.map((c) => [c.route, c.state])).toEqual([
      ['google', 'Daily limit'],
      ['oracle', 'Daily limit'],
    ]);
    expect(routeCards({ jobState: 'completed', cloudflareTakesPart: true, counts, live: {}, limitUntil: null }).every((c) => c.state === 'Done')).toBe(true);
  });
});

// ── the claim itself, in Postgres ──────────────────────────────────────────────

const PORT = 54361;
const load = () => {
  const c = loadConfig({
    DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
    CREDENTIALS_KEY: randomBytes(32).toString('base64'),
    LOG_LEVEL: 'silent',
  } as NodeJS.ProcessEnv);
  c.engine.bands = { ...BANDS };
  return c;
};

let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let userId: string;
let mega: string;
let drive: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-split-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(load().DATABASE_URL);
  await runMigrations(handle.db);
  await seedProviders(handle.db);
  const [u] = await handle.db.insert(users).values({ googleSub: 's', email: 's@t.co', role: 'user' }).returning({ id: users.id });
  userId = u!.id;
  const add = async (providerId: string) =>
    (await handle.db.insert(providerAccounts).values({ userId, providerId, label: providerId, authBlob: Buffer.from('x'), authMeta: {} }).returning({ id: providerAccounts.id }))[0]!.id;
  mega = await add('mega');
  drive = await add('gdrive');
}, 120_000);

afterAll(async () => {
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await handle.db.delete(jobs);
});

const engineFor = (name: TransferServer) =>
  new TransferEngine(load(), handle.db, new LogService(handle.db, { level: 'silent' }), new EventService(handle.db), new ProgressBus(), createMetrics(), new FakeRegistry(new Map()), {
    kind: 'server',
    name,
  });

/** A running transfer with one waiting file of each size. */
async function split(sizes: number[], from = mega, to = drive, server = 'auto'): Promise<string> {
  const [job] = await handle.db
    .insert(jobs)
    .values({ userId, name: 't', server, planner: 'oracle', sourceAccountId: from, destAccountId: to, sourceSelection: [], destFolderId: 'root', state: 'running' })
    .returning({ id: jobs.id });
  await handle.db.insert(jobFiles).values(sizes.map((size, i) => ({ jobId: job!.id, sourceNodeId: `n${i}`, sourcePath: `f${String(i).padStart(3, '0')}`, sizeBytes: size })));
  return job!.id;
}

type Claimer = { claimNextFiles(n: number, size: { atMost?: number; over?: number }): Promise<{ id: string; sizeBytes: number }[]> };
const claim = (route: TransferServer, n = 10, size: { atMost?: number; over?: number } = {}) =>
  (engineFor(route) as unknown as Claimer).claimNextFiles(n, size).then((files) => files.map((f) => f.sizeBytes).sort((a, b) => a - b));

describe('claiming a transfer split by size', () => {
  it('gives each route the files of its own band first, and records the route', async () => {
    const id = await split([10, 50, 300, 900, 5000, 8000]);
    expect(await claim('cloudflare')).toEqual([10, 50]);
    expect(await claim('oracle')).toEqual([300, 900]);
    expect(await claim('google')).toEqual([5000, 8000]);
    const rows = await handle.db.select({ size: jobFiles.sizeBytes, by: jobFiles.carriedBy }).from(jobFiles).where(eq(jobFiles.jobId, id));
    expect(Object.fromEntries(rows.map((r) => [r.size, r.by]))).toEqual({ 10: 'cloudflare', 50: 'cloudflare', 300: 'oracle', 900: 'oracle', 5000: 'google', 8000: 'google' });
  });

  it('gives Oracle a small file Cloudflare ran out of processor time on', async () => {
    const id = await split([10, 50]);
    await handle.db
      .update(jobFiles)
      .set({ error: CF_CPU_ERROR })
      .where(and(eq(jobFiles.jobId, id), eq(jobFiles.sizeBytes, 50)));
    expect(await claim('cloudflare')).toEqual([10]);
    expect(await claim('oracle')).toEqual([50]);
  });

  it('takes the nearest sizes once its own band is empty', async () => {
    await split([10, 60, 300, 900]);
    expect(await claim('google', 1)).toEqual([900]); // largest first
    expect(await claim('cloudflare', 10)).toEqual([10, 60]);
    expect(await claim('cloudflare', 1)).toEqual([300]); // then the smallest left
  });

  it('keeps Hostinger to the transfers given to it alone, whatever the size', async () => {
    await split([10, 300, 5000]);
    expect(await claim('hostinger')).toEqual([]);
    await handle.db.delete(jobs);
    await split([10, 300, 5000], mega, drive, 'hostinger');
    expect(await claim('google')).toEqual([]);
    expect(await claim('cloudflare')).toEqual([]);
    expect(await claim('hostinger')).toEqual([10, 300, 5000]);
  });

  it('lets Oracle take what is nearest its band', async () => {
    await split([5, 90, 2000, 9000]);
    expect(await claim('oracle', 1)).toEqual([90]);
    expect(await claim('oracle', 1)).toEqual([5]);
    expect(await claim('oracle', 1)).toEqual([2000]);
  });

  it('keeps the small-file places to their own band', async () => {
    await split([10, 5000]);
    expect(await claim('google', 10, { atMost: 100 })).toEqual([]);
    expect(await claim('google', 10, { over: 2000 })).toEqual([5000]);
  });

  it('leaves Cloudflare out of pairs other than MEGA to Drive: Google and Oracle split those', async () => {
    await split([10, 300, 5000], drive, mega);
    expect(await claim('cloudflare')).toEqual([]);
    expect(await claim('oracle')).toEqual([10, 300]);
    expect(await claim('google')).toEqual([5000]);
  });

  it('still gives a transfer for one route to that route only', async () => {
    await split([10, 5000], mega, drive, 'oracle');
    expect(await claim('google')).toEqual([]);
    expect(await claim('cloudflare')).toEqual([]);
    expect(await claim('oracle')).toEqual([10, 5000]);
  });
});
