import { readBuild } from './build-info.js';
import type { AppConfig } from './config.js';
import type { Db } from './db/client.js';
import type { TransferEngine } from './engine/engine.js';
import type { ProgressBus } from './realtime/bus.js';
import { listenSignals, sendSignals, type NewsSignal, type WorkSignal } from './realtime/signals.js';
import { EventService } from './services/event.service.js';
import type { LogService } from './services/log.service.js';
import type { SettingsService } from './services/settings.service.js';
import { TransferServers, type TransferServer } from './services/transfer-servers.service.js';

const NEWS_MS = 1000;
/** In rounds of NEWS_MS. */
const LIVE_EVERY = 2;
const REPORT_EVERY = 5;
/** Saved settings are read again this often, in case the message about a change got lost. */
const SETTINGS_EVERY = 60;

interface Parts {
  config: AppConfig;
  db: Db;
  log: LogService;
  events: EventService;
  bus: ProgressBus;
  engine: TransferEngine;
  settings: SettingsService;
}

/**
 * A transfer server: carries the transfers marked for it in the app's database and tells
 * the app how they go. It has no web address and no sign-in. Returns a function that stops it.
 */
export async function startWorker(server: TransferServer, p: Parts): Promise<() => Promise<void>> {
  const { commit } = readBuild();
  const servers = new TransferServers(p.db);

  // News for the app, sent together. Of a file's progress only the latest counts.
  let news: NewsSignal[] = [];
  const progress = new Map<string, NewsSignal>();
  p.bus.subscribe((event) => {
    if (event.t === 'file.progress') progress.set(event.fileId, { k: 'bus', event });
    else news.push({ k: 'bus', event });
  });
  p.events.onEvent((e) => {
    if (e.type.startsWith('Job') || EventService.isNotification(e.type as never)) {
      news.push({ k: 'event', event: { ...e, createdAt: e.createdAt.toISOString() } });
    }
  });

  const loadSettings = () =>
    p.settings.load().then(
      (warning) => {
        if (warning) p.log.warn('system', warning);
      },
      (err: Error) => p.log.warn('system', 'settings not read', { err: err.message }),
    );

  await p.engine.start();
  await servers.report(server, commit);
  const stopListening = listenSignals<WorkSignal>(p.config.DATABASE_URL, 'work', (s) => {
    if (s.op !== 'settings') return p.engine.handle(s);
    // Connections hold on to the old Google keys, so they are opened again.
    void loadSettings().then(() => p.engine.forgetAll());
  });

  let round = 0;
  const send = async () => {
    const out = [...news, ...progress.values()];
    news = [];
    progress.clear();
    if (round % LIVE_EVERY === 0) {
      const jobs = p.engine.liveJobs();
      if (Object.keys(jobs).length > 0) out.push({ k: 'live', server, jobs });
    }
    await sendSignals(p.db, 'news', out);
    if (round % REPORT_EVERY === 0) await servers.report(server, commit);
    if (round % SETTINGS_EVERY === 0) await loadSettings();
  };
  let sending = false;
  const timer = setInterval(() => {
    if (sending) return; // the database is slow or away
    sending = true;
    round += 1;
    void send()
      .catch(() => {}) // the next round will do: nothing here decides about files
      .finally(() => {
        sending = false;
      });
  }, NEWS_MS);
  p.log.info('system', 'transfer server ready', { server, commit });

  return async () => {
    clearInterval(timer);
    await p.engine.stop();
    await stopListening();
  };
}
