import pg from 'pg';
import { sql } from 'drizzle-orm';
import type { WsServerEvent } from '@cloudcopy/shared';
import type { Db } from '../db/client.js';
import type { StoredEvent } from '../services/event.service.js';

/**
 * Short messages between the app and the transfer servers, over PostgreSQL LISTEN/NOTIFY.
 * They only make things quick. One that gets lost does no harm: the database holds the
 * truth, and the transfer servers look at it every few seconds.
 */

/** App to transfer servers. */
export type WorkSignal =
  | { op: 'look' } // a transfer was added or may go on
  | { op: 'stop'; jobId?: string; fileId?: string }
  | { op: 'date'; jobId: string } // finished from the app: set the dates of its folders
  | { op: 'settings' }
  | { op: 'forget'; accountId: string };

/** Averages since this route started on the job: bytes per second of reading and of writing, null before any. */
export type Live = Record<string, { speedBps: number; activeFiles: number; downloadBps?: number | null; uploadBps?: number | null }>;

/** Transfer servers to app. */
export type NewsSignal =
  | { k: 'bus'; event: WsServerEvent }
  | { k: 'event'; event: Omit<StoredEvent, 'createdAt'> & { createdAt: string } }
  | { k: 'live'; server: string; jobs: Live };

const CHANNELS = { work: 'cloudcopy_work', news: 'cloudcopy_news' } as const;
type Channel = keyof typeof CHANNELS;

/** PostgreSQL refuses a message of 8000 bytes or more. */
const MAX_BYTES = 7900;
const RECONNECT_MS = 3000;
const PING_MS = 30_000;
const PING_LATE_MS = 10_000;

export async function sendSignals(db: Db, channel: Channel, messages: unknown[]): Promise<void> {
  const texts = messages.map((m) => JSON.stringify(m)).filter((t) => Buffer.byteLength(t) < MAX_BYTES);
  if (texts.length === 0) return;
  await db.execute(sql`SELECT pg_notify(${CHANNELS[channel]}, t) FROM jsonb_array_elements_text(${JSON.stringify(texts)}::jsonb) AS t`);
}

/** Listens on its own connection and comes back after every interruption. Returns a function that stops it. */
export function listenSignals<T>(url: string, channel: Channel, onSignal: (signal: T) => void): () => Promise<void> {
  let stopped = false;
  let client: pg.Client | null = null;
  let timer: NodeJS.Timeout | undefined;
  let ping: NodeJS.Timeout | undefined;

  const again = (from: pg.Client) => {
    if (client !== from) return; // already replaced
    client = null;
    clearInterval(ping);
    from.end().catch(() => {});
    if (!stopped) timer = setTimeout(connect, RECONNECT_MS);
  };
  const connect = () => {
    const c = new pg.Client({ connectionString: url, keepAlive: true, connectionTimeoutMillis: 15_000 });
    client = c;
    c.on('error', () => again(c));
    c.on('end', () => again(c));
    c.on('notification', (n) => {
      try {
        onSignal(JSON.parse(n.payload ?? '') as T);
      } catch {
        /* from another version: the regular look at the database covers it */
      }
    });
    c.connect()
      .then(() => c.query(`LISTEN ${CHANNELS[channel]}`))
      .then(() => {
        if (client !== c) return;
        // A connection that died silently is only noticed by using it.
        ping = setInterval(() => {
          const late = setTimeout(() => again(c), PING_LATE_MS);
          c.query('SELECT 1')
            .catch(() => again(c))
            .finally(() => clearTimeout(late));
        }, PING_MS);
      })
      .catch(() => again(c));
  };
  connect();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(ping);
    await client?.end().catch(() => {});
  };
}
