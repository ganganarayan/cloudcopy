import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { settings, transferServers } from '../db/schema.js';
import type { ServerWake } from './server-wake.service.js';
import type { CloudflareRoute } from './cloudflare.service.js';

/**
 * Routes that can carry a transfer. The app itself never carries file data: it goes from
 * cloud to cloud through one of these. Cloudflare is a Worker, not a machine: the app
 * plans its transfers and the Worker moves the bytes (MEGA to Drive only).
 */
export const TRANSFER_SERVERS = ['google', 'oracle', 'cloudflare'] as const;
export type TransferServer = (typeof TRANSFER_SERVERS)[number];
export const SERVER_LABELS: Record<TransferServer, string> = { google: 'Google Cloud', oracle: 'Oracle Cloud', cloudflare: 'Cloudflare' };
/** The machines that run this program as a transfer server (TRANSFER_SERVER). */
export const MACHINES = ['google', 'oracle'] as const;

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

  /** The server this user's transfers run on, until they choose another. */
  async selected(userId: string): Promise<TransferServer> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, choiceKey(userId)));
    return TRANSFER_SERVERS.find((s) => s === row?.value) ?? 'google';
  }

  async select(userId: string, kind: TransferServer): Promise<void> {
    const changed = { value: kind, updatedAt: new Date(), updatedBy: userId };
    await this.db
      .insert(settings)
      .values({ key: choiceKey(userId), ...changed })
      .onConflictDoUpdate({ target: settings.key, set: changed });
  }

  /** Called by the transfer server itself. The database's clock is used, so the machines need not agree on the time. */
  async report(kind: TransferServer, commit: string | null): Promise<void> {
    const seen = { commit, lastSeenAt: sql`now()` };
    await this.db.insert(transferServers).values({ kind, ...seen }).onConflictDoUpdate({ target: transferServers.kind, set: seen });
  }
}
