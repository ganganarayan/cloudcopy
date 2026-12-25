import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { events, jobFiles, jobs, providerAccounts, settings, users } from '../src/db/schema.js';
import { TransferEngine } from '../src/engine/engine.js';
import { withRetry } from '../src/engine/retry.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { CF_CPU_ERROR, CF_FREE_REQUESTS_A_DAY, CF_REFUSALS_A_DAY, CloudflareLimitError, CloudflareRoute, type ChunkJob } from '../src/services/cloudflare.service.js';
import { EventService } from '../src/services/event.service.js';
import { LogService } from '../src/services/log.service.js';
import { routeCards } from '../src/services/route-view.js';
import { TransferServers } from '../src/services/transfer-servers.service.js';
import { FakeRegistry } from './fakes.js';

const PORT = 54367;
const config = loadConfig({
  DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
  CREDENTIALS_KEY: randomBytes(32).toString('base64'),
  LOG_LEVEL: 'silent',
} as NodeJS.ProcessEnv);

let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let userId: string;
let mega: string;
let drive: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-cflimit-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(config.DATABASE_URL);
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
  await handle.db.delete(settings);
});

const health = () => Response.json({ engine: 'cloudcopy-worker', version: '1' });
/** A Worker that answers every piece with `reply`; counts how often it is asked for one. */
async function worker(reply: () => Response, now = { at: new Date('2026-12-25T18:00:00Z') }) {
  const seen = { pieces: 0 };
  const fake = (async (url: string) => {
    if (String(url).endsWith('/health')) return health();
    seen.pieces++;
    return reply();
  }) as unknown as typeof fetch;
  const make = () => new CloudflareRoute(config, handle.db, fake, () => now.at);
  const route = make();
  await route.save({ url: 'https://w.example', secret: 'a-secret-of-some-length', plan: 'free' }, userId);
  return { route, seen, now, restart: make };
}
const refused = () => new Response('error code: 1102', { status: 503 });
const fine = () => Response.json({ ok: true, status: 308, range: 'bytes=0-1', retryAfter: null, body: '' });
const piece = {} as ChunkJob;

describe('Cloudflare at its limits', () => {
  it('sends a refused piece once, and nothing more after a few refusals until the next day', async () => {
    const { route, seen, now, restart } = await worker(refused);
    for (let i = 1; i <= CF_REFUSALS_A_DAY; i++) {
      await expect(withRetry(() => route.chunk(piece))).rejects.toThrow(CF_CPU_ERROR);
      expect(seen.pieces).toBe(i);
    }
    for (let i = 0; i < 100; i++) await expect(withRetry(() => route.chunk(piece))).rejects.toBeInstanceOf(CloudflareLimitError);
    expect(seen.pieces).toBe(CF_REFUSALS_A_DAY);
    expect((await route.stopped())?.until).toBe('2026-12-26T00:00:00.000Z');

    // A restart of the app does not start it again; the next day does.
    const again = restart();
    await expect(again.chunk(piece)).rejects.toBeInstanceOf(CloudflareLimitError);
    expect(seen.pieces).toBe(CF_REFUSALS_A_DAY);
    now.at = new Date('2026-12-26T00:00:01Z');
    expect(await again.stopped()).toBeNull();
    await expect(again.chunk(piece)).rejects.toThrow(CF_CPU_ERROR);
    expect(seen.pieces).toBe(CF_REFUSALS_A_DAY + 1);
  });

  it('stops at once when the whole account is out of requests', async () => {
    const { route, seen } = await worker(() => new Response('error code: 1027', { status: 429 }));
    await expect(route.chunk(piece)).rejects.toBeInstanceOf(CloudflareLimitError);
    await expect(route.chunk(piece)).rejects.toBeInstanceOf(CloudflareLimitError);
    expect(seen.pieces).toBe(1);
  });

  it('leaves half of the free requests of the day to the websites', async () => {
    const { seen, restart } = await worker(fine);
    await handle.db.insert(settings).values({ key: 'transfer.cloudflare.day', value: { day: '2026-12-25', requests: CF_FREE_REQUESTS_A_DAY - 1, refusals: 0 } });
    const route = restart();
    await route.chunk(piece);
    await expect(route.chunk(piece)).rejects.toBeInstanceOf(CloudflareLimitError);
    expect(seen.pieces).toBe(1);
  });

  it('goes on when the plan is changed to Workers Paid', async () => {
    const { route } = await worker(refused);
    for (let i = 0; i < CF_REFUSALS_A_DAY; i++) await route.chunk(piece).catch(() => {});
    expect(await route.stopped()).not.toBeNull();
    await route.save({ url: 'https://w.example', plan: 'paid' }, userId);
    expect(await route.stopped()).toBeNull();
  });

  it.each(['auto', 'cloudflare'])('puts the file back in line unharmed and takes no more (%s)', async (server) => {
    const { route } = await worker(refused);
    const [job] = await handle.db
      .insert(jobs)
      .values({ userId, name: 't', server, planner: 'oracle', sourceAccountId: mega, destAccountId: drive, sourceSelection: [], destFolderId: 'root', state: 'running' })
      .returning({ id: jobs.id });
    await handle.db.insert(jobFiles).values([1, 2].map((i) => ({ jobId: job!.id, sourceNodeId: `n${i}`, sourcePath: `f${i}`, sizeBytes: 10 })));
    const engine = new TransferEngine(config, handle.db, new LogService(handle.db, { level: 'silent' }), new EventService(handle.db), new ProgressBus(), createMetrics(), new FakeRegistry(new Map()), {
      kind: 'server',
      name: 'cloudflare',
    });
    engine.cloudflare = route;
    const inner = engine as unknown as {
      claimNextFiles(n: number, size: object): Promise<{ id: string }[]>;
      handOffFromCloudflare(file: object, userId: string, err: unknown): Promise<boolean>;
    };
    const [file] = await inner.claimNextFiles(1, {});
    let last: unknown;
    for (let i = 0; i < CF_REFUSALS_A_DAY; i++) last = await route.chunk(piece).catch((e: unknown) => e);
    expect(await inner.handOffFromCloudflare(file!, userId, last)).toBe(true);
    expect(await inner.handOffFromCloudflare(file!, userId, last)).toBe(true);
    expect(await handle.db.select().from(events).where(eq(events.type, 'CloudflareLimitReached'))).toHaveLength(1);
    await handle.db.delete(events);
    const [row] = await handle.db.select().from(jobFiles).where(eq(jobFiles.id, file!.id));
    expect(row).toMatchObject({ state: 'pending', attempt: 0, claimedBy: null });
    expect(engine.draining).toBe(true);
    // Its own transfers go to another server; one split by size stays with Google and Oracle.
    expect(await engine.handOver(await new TransferServers(handle.db).standIn())).toBe(server === 'cloudflare' ? 1 : 0);
  });

  it('shows the stop on the Cloudflare card only', () => {
    const until = '2026-12-26T00:00:00.000Z';
    const cards = routeCards({ jobState: 'running', cloudflareTakesPart: true, counts: [], live: {}, limitUntil: null, cloudflareStoppedUntil: until });
    expect(cards.map((c) => [c.route, c.state, c.stoppedUntil])).toEqual([
      ['google', 'Waiting', null],
      ['oracle', 'Waiting', null],
      ['cloudflare', 'Stopped today', until],
    ]);
  });
});
