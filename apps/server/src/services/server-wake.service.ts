import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { jobs, settings, transferServers } from '../db/schema.js';
import { openSecret, sealSecret } from '../security/crypto.js';
import type { LogService } from './log.service.js';
import { machineStatus, parseServiceKey, startMachine, type Machine, type ServiceKey } from './compute.js';
import { maskSecret } from './settings.service.js';
import type { TransferServer } from './transfer-servers.service.js';

/** Servers the app can turn on. Oracle's machine is free, so it simply stays on. */
export const WAKEABLE: readonly TransferServer[] = ['google'];

/** Transfers in these states need their server. Paused, finished and failed ones do not. */
export const ACTIVE_JOB_STATES = ['queued', 'preparing', 'scanning', 'planning', 'running', 'retrying'] as const;

/** After a transfer is started or resumed, the app watches its server this long. */
const WATCH_MS = 6 * 60_000;
const WATCH_EVERY_MS = 20_000;
/** A server silent this long is taken to be off. */
const SILENT_SEC = 45;
/** Google is not asked to start a machine more often than this. */
const START_EVERY_MS = 60_000;

/** How often the alarm looks for work that may go on again. */
const ALARM_EVERY_MS = 2 * 60_000;

const key = (kind: TransferServer) => `server.wake:${kind}`;

interface Saved extends Machine {
  email: string;
  keyId: string;
  /** The whole key file, AES-256-GCM sealed, base64. */
  sealed: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}

export interface WakeView extends Machine {
  email: string;
  keyMask: string;
}

/**
 * Turns a sleeping transfer server on when a transfer needs it. The server turns itself off
 * again a few minutes after its last transfer (deploy/autosleep.sh).
 */
export class ServerWake {
  private readonly secretKey: Buffer;
  private readonly capBytes: () => number;
  private readonly watching = new Map<TransferServer, number>();
  private readonly askedAt = new Map<TransferServer, number>();

  constructor(
    config: AppConfig,
    private readonly db: Db,
    private readonly log: LogService,
    /** Development: the app carries the transfers itself, so there is nothing to wake. */
    private readonly local = false,
  ) {
    this.secretKey = Buffer.from(config.CREDENTIALS_KEY, 'base64');
    this.capBytes = () => config.engine.destDailyCapBytes; // Settings can change it
  }

  /**
   * Turn on a sleeping server whose work can go on again: above all one that went to sleep
   * at the destination's daily limit, once that window has reset. At most once per
   * ALARM_EVERY_MS however often it is called.
   */
  async tick(): Promise<void> {
    if (this.local || Date.now() - this.tickedAt < ALARM_EVERY_MS) return;
    this.tickedAt = Date.now();
    for (const kind of WAKEABLE) {
      try {
        if (await this.active(kind)) await this.check(kind);
      } catch (err) {
        this.log.warn('system', 'transfer server not woken', { server: kind, err: (err as Error).message });
      }
    }
  }
  private tickedAt = 0;

  /**
   * tick() every few minutes, for the transfer servers: the always-on Oracle machine wakes
   * the Google one. Not in the app, where a timer would keep Railway from letting it sleep:
   * the app ticks when it is used. Returns a function that stops it.
   */
  alarm(): () => void {
    if (this.local) return () => {};
    const timer = setInterval(() => void this.tick(), ALARM_EVERY_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  private async saved(kind: TransferServer): Promise<Saved | null> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, key(kind)));
    return (row?.value as Saved | undefined) ?? null;
  }

  /** The saved key, unless it is disabled. */
  private async active(kind: TransferServer): Promise<Saved | null> {
    const s = await this.saved(kind);
    return s?.off ? null : s;
  }

  /** For Settings. The key itself leaves the server only through View and Copy (keys.service.ts). */
  async view(kind: TransferServer): Promise<WakeView | null> {
    const s = await this.saved(kind);
    return s ? { project: s.project, zone: s.zone, instance: s.instance, email: s.email, keyMask: maskSecret(s.keyId) } : null;
  }

  async configured(kind: TransferServer): Promise<boolean> {
    return !this.local && WAKEABLE.includes(kind) && (await this.active(kind)) !== null;
  }

  /**
   * Saves where the machine is and the key that may turn it on, then asks Google about the
   * machine with it. Without a new key the saved one is kept.
   */
  async save(kind: TransferServer, input: Partial<Machine> & { key?: string }, by: string): Promise<{ view: WakeView; status: string }> {
    const before = await this.saved(kind);
    let serviceKey: ServiceKey;
    if (input.key) {
      const parsed = parseServiceKey(input.key);
      if (!parsed) throw new Error('That is not a service account key. Paste the whole JSON file from Google Cloud.');
      serviceKey = parsed;
    } else if (before) {
      serviceKey = this.open(before);
    } else {
      throw new Error('Paste the service account key');
    }
    const machine: Machine = {
      project: input.project || serviceKey.project_id || '',
      zone: input.zone || '',
      instance: input.instance || '',
    };
    if (!machine.project || !machine.zone || !machine.instance) throw new Error('Enter the project, zone and machine name');
    const status = await machineStatus(serviceKey, machine); // throws when Google refuses: nothing is saved then
    const value: Saved = {
      ...machine,
      email: serviceKey.client_email,
      keyId: serviceKey.private_key_id ?? serviceKey.client_email,
      sealed: sealSecret(JSON.stringify(serviceKey), this.secretKey).toString('base64'),
    };
    if (before?.off && !input.key) value.off = true; // only a new key switches it on again
    const changed = { value, updatedAt: new Date(), updatedBy: by };
    await this.db.insert(settings).values({ key: key(kind), ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
    this.log.info('system', 'wake settings saved', { server: kind, by });
    return { view: (await this.view(kind))!, status };
  }

  /** The saved key of a server's machine, for the billing export, which may use the same service account. */
  async serviceKey(kind: TransferServer): Promise<ServiceKey | null> {
    const s = await this.active(kind);
    return s ? this.open(s) : null;
  }

  private open(s: Saved): ServiceKey {
    return JSON.parse(openSecret(Buffer.from(s.sealed, 'base64'), this.secretKey).toString('utf8')) as ServiceKey;
  }

  /**
   * Called when a transfer is started, resumed or retried. Watches the server for a few
   * minutes and turns it on whenever it has work and is silent. Watching for a while, and not
   * only once, also covers a server that was just turning itself off when the work came.
   */
  nudge(kind: TransferServer | 'auto'): void {
    if (kind === 'auto') kind = 'google'; // split by size: Google carries the big files
    if (this.local || !WAKEABLE.includes(kind)) return;
    const until = Date.now() + WATCH_MS;
    const running = this.watching.has(kind);
    this.watching.set(kind, until);
    if (running) return;
    const round = async () => {
      if (Date.now() > (this.watching.get(kind) ?? 0)) {
        this.watching.delete(kind);
        return;
      }
      try {
        await this.check(kind);
      } catch (err) {
        this.log.warn('system', 'transfer server not woken', { server: kind, err: (err as Error).message });
      }
      setTimeout(() => void round(), WATCH_EVERY_MS).unref();
    };
    void round();
  }

  private async check(kind: TransferServer): Promise<void> {
    // Work that can go on now. A running transfer whose destination reached its daily
    // limit waits for the window to reset: no reason to turn a machine on for it before.
    const res = await this.db.execute(sql`
      SELECT count(*)::int AS n FROM jobs j
      LEFT JOIN provider_accounts pa ON pa.id = j.dest_account_id
      WHERE (j.server = ${kind} OR j.server = 'auto') AND j.state IN ${sql.raw(`(${ACTIVE_JOB_STATES.map((x) => `'${x}'`).join(', ')})`)}
        AND NOT (j.state = 'running' AND COALESCE(pa.uploaded_24h, 0) >= ${this.capBytes()}
                 AND pa.uploaded_24h_reset_at > now())
    `);
    const work = { n: Number(res.rows[0]?.n ?? 0) };
    if (!work?.n) {
      this.watching.delete(kind); // nothing to carry: the next nudge starts watching again
      return;
    }
    const [seen] = await this.db
      .select({ online: sql<boolean>`${transferServers.lastSeenAt} > now() - make_interval(secs => ${SILENT_SEC})` })
      .from(transferServers)
      .where(eq(transferServers.kind, kind));
    if (seen?.online) return;
    if (Date.now() - (this.askedAt.get(kind) ?? 0) < START_EVERY_MS) return;
    const s = await this.active(kind);
    if (!s) return;
    this.askedAt.set(kind, Date.now());
    const before = await startMachine(this.open(s), s);
    if (before === 'TERMINATED' || before === 'SUSPENDED') this.log.info('system', 'transfer server turned on', { server: kind });
  }
}
