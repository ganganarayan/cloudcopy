import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { settings, transferServers } from '../db/schema.js';
import type { ServerWake } from './server-wake.service.js';
import type { CloudflareRoute } from './cloudflare.service.js';
import { TrafficGuard } from './traffic-guard.service.js';

/**
 * Routes that can carry a transfer. The app itself never carries file data: it goes from
 * cloud to cloud through one of these. Cloudflare is a Worker, not a machine: the app
 * plans its transfers and the Worker moves the bytes (MEGA to Drive only). Hostinger is a
 * container of its own next to the live app, on the same server.
 */
export const TRANSFER_SERVERS = ['hostinger', 'google', 'oracle', 'cloudflare'] as const;
export type TransferServer = (typeof TRANSFER_SERVERS)[number];
export const SERVER_LABELS: Record<TransferServer, string> = {
  hostinger: 'Hostinger',
  google: 'Google Cloud',
  oracle: 'Oracle Cloud',
  cloudflare: 'Cloudflare',
};
/** The machines that run this program as a transfer server (TRANSFER_SERVER). */
export const MACHINES = ['hostinger', 'google', 'oracle'] as const;
/** The machines that share a transfer split by size, and can list its files. Hostinger takes no part in one. */
const SPLIT_MACHINES = ['google', 'oracle'] as const;
/** What "Run transfers on" can be set to: one route, or Google, Oracle and Cloudflare at once, by file size. */
export const RUN_CHOICES = [...TRANSFER_SERVERS, 'auto'] as const;
export type RunChoice = (typeof RUN_CHOICES)[number];
export const CHOICE_LABELS: Record<RunChoice, string> = { ...SERVER_LABELS, auto: 'Google, Oracle and Cloudflare, by file size' };

/** Cloudflare carries only MEGA to Google Drive. Provider ids of the two accounts. */
export const cloudflarePair = (pair: { from?: string; to?: string }) => pair.from === 'mega' && pair.to === 'gdrive';

/** A server reports every few seconds. Silent for this long, it counts as not connected. */
const SILENT_SEC = 30;
const choiceKey = (userId: string) => `transfer.server:${userId}`;

export class TransferServers {
  constructor(
    private readonly db: Db,
    /** Development: this process carries the transfers itself, so every choice works. */
    private readonly local = false,
    /** Turns a sleeping server on. Left out on the transfer servers themselves. */
    private readonly wake?: ServerWake,
    private readonly cloudflare?: CloudflareRoute,
  ) {}

  async list() {
    const rows = await this.db
      .select({
        kind: transferServers.kind,
        commit: transferServers.commit,
        lastSeenAt: transferServers.lastSeenAt,
        online: sql<boolean>`${transferServers.lastSeenAt} > now() - make_interval(secs => ${SILENT_SEC})`,
      })
      .from(transferServers);
    const wakes = new Set<TransferServer>();
    for (const kind of TRANSFER_SERVERS) if (await this.wake?.configured(kind)) wakes.add(kind);
    const cloudflareOnline = (await this.cloudflare?.online()) ?? false;
    return TRANSFER_SERVERS.map((kind) => {
      if (kind === 'cloudflare') {
        // Answering is what counts: the app itself carries out its transfers' plans.
        return { kind, label: SERVER_LABELS[kind], online: cloudflareOnline, lastSeenAt: null, commit: null, wakes: false };
      }
      const row = rows.find((r) => r.kind === kind);
      return {
        kind,
        label: SERVER_LABELS[kind],
        online: this.local || (row?.online ?? false),
        lastSeenAt: row?.lastSeenAt ?? null,
        commit: row?.commit ?? null,
        /** Off, but the app turns it on when a transfer is started for it. */
        wakes: wakes.has(kind),
      };
    });
  }

  /** Where this user's transfers run. Until they choose: Hostinger, or Google where Hostinger was never set up. */
  async selected(userId: string): Promise<RunChoice> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, choiceKey(userId)));
    const chosen = RUN_CHOICES.find((s) => s === row?.value);
    return chosen ?? this.standIn();
  }

  /** What carries transfers when no route was chosen, or the chosen one is at its limit. */
  async standIn(): Promise<'hostinger' | 'google'> {
    const [hostinger] = await this.db.select({ kind: transferServers.kind }).from(transferServers).where(eq(transferServers.kind, 'hostinger'));
    return hostinger ? 'hostinger' : 'google';
  }

  async select(userId: string, kind: RunChoice): Promise<void> {
    const changed = { value: kind, updatedAt: new Date(), updatedBy: userId };
    await this.db
      .insert(settings)
      .values({ key: choiceKey(userId), ...changed })
      .onConflictDoUpdate({ target: settings.key, set: changed });
  }

  /**
   * Where a new transfer goes, or why it cannot start now. A transfer split by size gets a
   * machine that lists its files and looks after it: a connected one, Google first, else
   * one that wakes up for it.
   */
  async place(
    choice: RunChoice,
    pair: { from?: string; to?: string },
  ): Promise<{ server: RunChoice; planner?: (typeof SPLIT_MACHINES)[number] } | { refused: string }> {
    if (choice === 'cloudflare' && !cloudflarePair(pair)) {
      return { refused: 'Cloudflare carries only MEGA to Google Drive. Choose Hostinger, Google Cloud or Oracle Cloud under "Run transfers on" for this one.' };
    }
    const list = await this.list();
    // At its limit for today, Cloudflare's transfers go to another server until tomorrow.
    if (choice === 'cloudflare' && (await this.cloudflare?.stopped())) choice = await this.standIn();
    // Over its monthly traffic, Hostinger's transfers go to Google Cloud until the next month.
    if (choice === 'hostinger' && (await new TrafficGuard(this.db).view()).reached) choice = 'google';
    if (choice === 'auto') {
      const machines = list.filter((s) => (SPLIT_MACHINES as readonly string[]).includes(s.kind));
      const pick = machines.find((s) => s.online) ?? machines.find((s) => s.wakes);
      if (!pick) return { refused: 'Neither Google Cloud nor Oracle Cloud is connected right now. Try again in a minute.' };
      return { server: 'auto', planner: pick.kind as (typeof SPLIT_MACHINES)[number] };
    }
    // A sleeping server is turned on: the transfer waits in line until it is up.
    if (!list.some((s) => s.kind === choice && (s.online || s.wakes))) {
      return { refused: `${SERVER_LABELS[choice]} is not connected right now. Choose another under "Run transfers on", or try again in a minute.` };
    }
    return { server: choice };
  }

  /** Called by the transfer server itself. The database's clock is used, so the machines need not agree on the time. */
  async report(kind: TransferServer, commit: string | null): Promise<void> {
    const seen = { commit, lastSeenAt: sql`now()` };
    await this.db.insert(transferServers).values({ kind, ...seen }).onConflictDoUpdate({ target: transferServers.kind, set: seen });
  }
}
