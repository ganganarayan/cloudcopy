import { readFile } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';

const USED = 'traffic.hostinger.used';
const LIMIT = 'traffic.hostinger.limit';
/** Of the 8 TB a month in the server's plan: the live apps on it need the rest. */
export const DEFAULT_TRAFFIC_LIMIT_GB = 5000;
export const MAX_TRAFFIC_LIMIT_GB = 7000;

export interface TrafficView {
  /** The month counted, as YYYY-MM. Hostinger starts again each month. */
  month: string;
  usedGb: number;
  limitGb: number;
  reached: boolean;
}

const monthOf = (d: Date) => d.toISOString().slice(0, 7);

/** Bytes in and out of this container since it started, from /proc/net/dev. Local traffic inside it is left out. */
export function countBytes(procNetDev: string): number {
  let total = 0;
  for (const line of procNetDev.split('\n')) {
    const m = /^\s*([^:\s]+):\s*(.+)$/.exec(line);
    if (!m || m[1] === 'lo') continue;
    const f = m[2]!.trim().split(/\s+/).map(Number);
    total += (f[0] ?? 0) + (f[8] ?? 0);
  }
  return total;
}

/**
 * How much of the monthly traffic of the Hostinger server its transfer route has used. Past
 * the plan's limit Hostinger slows the whole server down, the live apps included, so the
 * route stops well before it and its transfers go on at Google Cloud. In and out both count.
 */
export class TrafficGuard {
  /** The counter at the last save. The first save after a start takes everything since then. */
  private last = 0;

  constructor(
    private readonly db: Db,
    private readonly read: () => Promise<number> = async () => countBytes(await readFile('/proc/net/dev', 'utf8')),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** On the Hostinger transfer server: adds what went through since the last call. */
  async measure(): Promise<void> {
    const seen = await this.read();
    const bytes = seen >= this.last ? seen - this.last : seen;
    const month = monthOf(this.now());
    await this.db.execute(sql`
      INSERT INTO settings (key, value) VALUES (${USED}, jsonb_build_object('month', ${month}::text, 'bytes', ${bytes}::bigint))
      ON CONFLICT (key) DO UPDATE SET updated_at = now(), value = jsonb_build_object('month', ${month}::text, 'bytes',
        ${bytes}::bigint + CASE WHEN settings.value->>'month' = ${month}::text THEN (settings.value->>'bytes')::bigint ELSE 0 END)
    `);
    this.last = seen; // only once saved: what could not be saved is counted next time
  }

  async view(): Promise<TrafficView> {
    const month = monthOf(this.now());
    const [used] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, USED));
    const [limit] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, LIMIT));
    const u = used?.value as { month: string; bytes: number } | undefined;
    const usedGb = u?.month === month ? u.bytes / 1e9 : 0;
    const limitGb = (limit?.value as { gb: number } | undefined)?.gb ?? DEFAULT_TRAFFIC_LIMIT_GB;
    return { month, usedGb, limitGb, reached: usedGb >= limitGb };
  }

  async saveLimit(gb: number, by: string): Promise<void> {
    const changed = { value: { gb }, updatedAt: new Date(), updatedBy: by };
    await this.db.insert(settings).values({ key: LIMIT, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
  }
}
