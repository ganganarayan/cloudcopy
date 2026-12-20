import 'dotenv/config';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { seedProviders } from './db/seed.js';
import { LogService } from './services/log.service.js';
import { EventService } from './services/event.service.js';
import { FlagsService } from './services/flags.service.js';
import { ProviderAccountService } from './services/provider-account.service.js';
import { SettingsService } from './services/settings.service.js';
import { AuthService } from './services/auth.service.js';
import { createMetrics } from './observability/metrics.js';
import { ProviderRegistry } from './providers/registry.js';
import { FileIndex } from './services/file-index.service.js';
import { FilesService } from './services/files.service.js';
import { ProgressBus } from './realtime/bus.js';
import { TransferEngine } from './engine/engine.js';
import { buildServer } from './api/server.js';

// Boot order: config → migrate → seed → recover(engine.start) → listen → pump.
const config = loadConfig();
const { db, pool } = createDb(config.DATABASE_URL);
const log = new LogService(db, { level: config.LOG_LEVEL });

try {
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
  const settings = new SettingsService(config, db);
  const settingsWarning = await settings.load();
  if (settingsWarning) log.warn('system', settingsWarning);

  const events = new EventService(db);
  const flags = new FlagsService(db);
  const metrics = createMetrics();
  const bus = new ProgressBus();
  const registry = new ProviderRegistry(config);
  const accounts = new ProviderAccountService(config, db);
  const engine = new TransferEngine(config, db, log, events, bus, metrics, registry);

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

  const app = await buildServer({ config, db, log, events, flags, metrics, accounts, engine, bus, auth, settings, index, files });
  await engine.start();
  await app.listen({ host: config.HOST, port: config.PORT });
  files.start();
  void index.start().catch((err: Error) => log.warn('system', 'file lists not started', { err: err.message }));
  log.info('system', 'server listening', { host: config.HOST, port: config.PORT });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('system', 'shutting down', { signal });
    try {
      files.stop();
      await engine.stop();
      await app.close();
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
} catch (err) {
  log.pino.fatal({ err }, 'boot failed');
  await log.close().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
}
