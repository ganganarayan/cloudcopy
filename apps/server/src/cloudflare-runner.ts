import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { jobs } from './db/schema.js';
import { SPLIT } from './engine/route-bands.js';
import type { LogService } from './services/log.service.js';
import { ACTIVE_JOB_STATES } from './services/server-wake.service.js';

/** Looked at most this often when the app is used. */
const ENSURE_EVERY_MS = 30_000;
/** While running: how often it looks whether any Cloudflare transfer is left. */
const CHECK_EVERY_MS = 60_000;
/** Stops after this many looks in a row with nothing left. */
const IDLE_LOOKS = 3;
/**
 * Files at once on the Cloudflare route, instead of the number in Settings: the Worker moves
 * the bytes and this side only gives instructions, so small files can go many at a time.
 */
export const CLOUDFLARE_FILES_AT_ONCE = 24;

/**
 * Carries out the plans of Cloudflare transfers in the app's own process: the Worker moves
 * the bytes, this side claims files, opens Drive uploads and records progress. It runs only
 * while there is such a transfer, so the app can still go to sleep (Railway's serverless
 * setting) when there is none: it is started on boot and when the app is used, never by a timer.
 */
export class CloudflareRunner {
  private stop: (() => Promise<void>) | null = null;
  private starting: Promise<void> | null = null;
  private lookedAt = 0;
  private idle = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly log: LogService,
    private readonly start: () => Promise<() => Promise<void>>,
  ) {}

  private async hasWork(): Promise<boolean> {
    const rows = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          inArray(jobs.state, [...ACTIVE_JOB_STATES]),
          or(
            eq(jobs.server, 'cloudflare'),
            // Split by size: Cloudflare takes part only from MEGA to Google Drive.
            and(
              eq(jobs.server, SPLIT),
              sql`EXISTS (SELECT 1 FROM provider_accounts sa, provider_accounts pa
                          WHERE sa.id = ${jobs.sourceAccountId} AND sa.provider_id = 'mega'
                            AND pa.id = ${jobs.destAccountId} AND pa.provider_id = 'gdrive')`,
            ),
          ),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /** Start if there is Cloudflare work. Cheap to call on every request. */
  ensure(): void {
    if (this.stop || this.starting || Date.now() - this.lookedAt < ENSURE_EVERY_MS) return;
    this.lookedAt = Date.now();
    this.starting = this.hasWork()
      .then(async (work) => {
        if (!work || this.stop) return;
        this.stop = await this.start();
        this.idle = 0;
        this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
        this.log.info('system', 'Cloudflare transfers started in the app');
      })
      .catch((err: Error) => this.log.warn('system', 'Cloudflare transfers not started', { err: err.message }))
      .finally(() => {
        this.starting = null;
      });
  }

  /** Started from a request that just created or resumed a transfer Cloudflare carries (or helps carry). */
  now(): void {
    this.lookedAt = 0;
    this.ensure();
  }

  private async check(): Promise<void> {
    const work = await this.hasWork().catch(() => true);
    this.idle = work ? 0 : this.idle + 1;
    if (this.idle >= IDLE_LOOKS) await this.shutdown();
  }

  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const stop = this.stop;
    this.stop = null;
    if (stop) {
      await stop().catch(() => {});
      this.log.info('system', 'Cloudflare transfers stopped in the app: none left');
    }
  }
}
