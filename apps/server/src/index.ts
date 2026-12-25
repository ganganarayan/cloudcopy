import 'dotenv/config';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { seedProviders } from './db/seed.js';
import { LogService } from './services/log.service.js';
import { EventService } from './services/event.service.js';
import { FlagsService } from './services/flags.service.js';
import { ProviderAccountService } from './services/provider-account.service.js';
import { MailService } from './services/mail.service.js';
import { SettingsService } from './services/settings.service.js';
import { AuthService } from './services/auth.service.js';
import { createMetrics } from './observability/metrics.js';
import { ProviderRegistry } from './providers/registry.js';
import { FileIndex } from './services/file-index.service.js';
import { FilesService } from './services/files.service.js';
import { ProgressBus } from './realtime/bus.js';
import { TransferEngine } from './engine/engine.js';
import { buildServer } from './api/server.js';
import { listenSignals, sendSignals, type NewsSignal, type WorkSignal } from './realtime/signals.js';
import { startWorker } from './worker.js';
import { ServerWake } from './services/server-wake.service.js';
import { CloudflareRoute } from './services/cloudflare.service.js';
import { BillingService } from './services/billing.service.js';
import { CLOUDFLARE_FILES_AT_ONCE, CloudflareRunner } from './cloudflare-runner.js';

// The same program in two roles. With TRANSFER_SERVER set it carries transfers and nothing else.
// Without it, it is the app: pages, sign-in, lists and the database, and no file data.
// Boot order of the app: config → migrate → seed → listen.
const config = loadConfig();
const { db, pool } = createDb(config.DATABASE_URL);
const log = new LogService(db, { level: config.LOG_LEVEL });

function onShutdown(stop: () => Promise<void>): void {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('system', 'shutting down', { signal });
    try {
      await stop();
      await log.close();
      await pool.end();
      process.exit(0);
    } catch (err) {
      console.error('shutdown error', err);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

async function runTransferServer(server: NonNullable<typeof config.TRANSFER_SERVER>): Promise<void> {
  // The app looks after the structure of the database, this process only uses it.
  const settings = new SettingsService(config, db);
  const warning = await settings.load();
  if (warning) log.warn('system', warning);
  const events = new EventService(db);
  const bus = new ProgressBus();
  const engine = new TransferEngine(config, db, log, events, bus, createMetrics(), new ProviderRegistry(config), { kind: 'server', name: server });
  // Wakes the Google machine when its work can go on again (this one may be Oracle, always on).
  const stopAlarm = new ServerWake(config, db, log).alarm();
  const stopWorker = await startWorker(server, { config, db, log, events, bus, engine, settings });
  onShutdown(async () => {
    stopAlarm();
    await stopWorker();
  });
}

/** With no request and no open window for this long, the app stops listening for news. */
const NEWS_IDLE_MS = 10 * 60_000;

async function runApp(): Promise<void> {
  await runMigrations(db);
  await seedProviders(db);
  log.info('system', 'migrations applied, provider catalog seeded');

  if (config.engine.clamped) {
    log.warn('system', 'ENGINE_CHUNKS_PER_FILE clamped to fit memory budget', {
      chunksPerFile: config.engine.chunksPerFile,
      budgetMb: config.engine.memoryBudgetMb,
    });
  }

  // Before anything that reads the config: saved settings win over environment variables.
  // In development there are no transfer servers, so the app does their work too.
  const remote = config.NODE_ENV === 'production';
  const settings = new SettingsService(config, db, remote);
  const settingsWarning = await settings.load();
  if (settingsWarning) log.warn('system', settingsWarning);

  const events = new EventService(db);
  const flags = new FlagsService(db);
  const metrics = createMetrics();
  const bus = new ProgressBus();
  const registry = new ProviderRegistry(config);
  const accounts = new ProviderAccountService(config, db);
  const tell = (s: WorkSignal) =>
    void sendSignals(db, 'work', [s]).catch((err: Error) => log.warn('system', 'transfer servers not told', { err: err.message }));
  const engine = new TransferEngine(config, db, log, events, bus, metrics, registry, remote ? { kind: 'app', tell } : { kind: 'all' });
  const cloudflare = new CloudflareRoute(config, db);
  engine.cloudflare = cloudflare;
  // Cloudflare transfers are carried out here, by a transfer-server engine of their own, with
  // its own bus and events: its news reaches the app the way a machine's does.
  const cloudflareRunner = remote
    ? new CloudflareRunner(db, log, () => {
        const cfEvents = new EventService(db);
        const cfBus = new ProgressBus();
        const cfEngine = new TransferEngine(config, db, log, cfEvents, cfBus, metrics, new ProviderRegistry(config), { kind: 'server', name: 'cloudflare' });
        cfEngine.cloudflare = cloudflare;
        cfEngine.filesAtOnce = CLOUDFLARE_FILES_AT_ONCE;
        return startWorker('cloudflare', { config, db, log, events: cfEvents, bus: cfBus, engine: cfEngine, settings });
      })
    : undefined;

  const index = new FileIndex(db, registry, log);
  const files = new FilesService(db, index, registry, log);
  engine.sourceLister = (id) => index.lister(id);
  events.onEvent((e) => {
    if (e.type !== 'JobCompleted' && e.type !== 'JobFailed' && e.type !== 'JobCancelled') return;
    void index.afterJob(String((e.payload as { jobId: string }).jobId)).catch(() => {});
  });

  const auth = new AuthService(config, db);
  if (await auth.needsSetup()) {
    // Console only: the code must not land in the logs table.
    console.log(`No super admin yet. Open the app and create one with setup code: ${auth.setupCode}`);
  }

  // Mirror engine events into the notification stream for the bell.
  events.onEvent((e) => {
    if (EventService.isNotification(e.type as never)) {
      bus.publish({ t: 'notification', eventId: String(e.id), type: e.type, payload: e.payload, createdAt: e.createdAt.toISOString() });
    }
  });

  // News from the transfer servers is only needed while someone has the app open. Not
  // listening otherwise lets the app sleep (Railway's serverless setting): the listening
  // connection's pings would keep it awake. Everything also stays in the database.
  const wake = new ServerWake(config, db, log, !remote);
  const billing = new BillingService(config, db, () => wake.serviceKey('google'));
  let stopNews: (() => Promise<void>) | null = null;
  let usedAt = Date.now();
  const listenNews = () => {
    usedAt = Date.now();
    void wake.tick(); // someone is here: wake a server whose work can go on
    cloudflareRunner?.ensure();
    if (!remote || stopNews) return;
    stopNews = listenSignals<NewsSignal>(config.DATABASE_URL, 'news', (n) => {
      if (n.k === 'bus') bus.publish(n.event);
      else if (n.k === 'live') engine.heard(n.server, n.jobs);
      else events.deliver({ ...n.event, createdAt: new Date(n.event.createdAt) });
    });
  };
  const idle = setInterval(() => {
    if (!stopNews || bus.listeners() > 0 || Date.now() - usedAt < NEWS_IDLE_MS) return;
    const stop = stopNews;
    stopNews = null;
    void stop().catch(() => {});
  }, 60_000);
  idle.unref();
  const app = await buildServer({ config, db, log, events, flags, metrics, accounts, engine, bus, auth, settings, mail: new MailService(config, db), index, files, wake, cloudflare, billing, cloudflareRunner, onUse: listenNews });
  listenNews();
  const stopListening = async () => {
    clearInterval(idle);
    await stopNews?.();
  };
  await engine.start();
  await app.listen({ host: config.HOST, port: config.PORT });
  files.start();
  void index.start().catch((err: Error) => log.warn('system', 'file lists not started', { err: err.message }));
  log.info('system', 'server listening', { host: config.HOST, port: config.PORT });

  onShutdown(async () => {
    files.stop();
    await cloudflareRunner?.shutdown();
    await stopListening();
    await engine.stop();
    await app.close();
  });
}

try {
  await (config.TRANSFER_SERVER ? runTransferServer(config.TRANSFER_SERVER) : runApp());
} catch (err) {
  log.pino.fatal({ err }, 'boot failed');
  await log.close().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
}
