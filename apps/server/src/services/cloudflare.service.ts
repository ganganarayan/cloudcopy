import { eq } from 'drizzle-orm';
import { ProviderError, type ProviderErrorCode, type RawReply } from '@cloudcopy/provider-sdk';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { openSecret, sealSecret } from '../security/crypto.js';
import { maskSecret } from './settings.service.js';

const KEY = 'transfer.cloudflare';
const DAY = 'transfer.cloudflare.day';
/** A health answer is trusted this long; asked at most this often. */
const HEALTH_MS = 30_000;
const HEALTH_TIMEOUT_MS = 10_000;
/** One piece of at most 64 MiB: even slow, it is done well within this. */
const CHUNK_TIMEOUT_MS = 10 * 60_000;

/**
 * free: Cloudflare's free plan allows 10 ms of processor time per request, so pieces are
 * small and the Worker checks only small files by MD5 (the others by size; a move keeps their original).
 * paid: Workers Paid, large pieces with the MD5 checked end to end.
 */
/** How a file Cloudflare ran out of processor time on is marked: the engine hands it to Oracle. */
export const CF_CPU_ERROR = 'Cloudflare stopped the Worker: it used more processor time than the plan allows';

/**
 * Cloudflare refuses a piece that needs more processor time than the plan allows, and refuses
 * it again when it is sent again. After this many refusals in a day the route stops until the
 * next day (00:00 UTC, when Cloudflare starts counting again) and the other routes go on.
 */
export const CF_REFUSALS_A_DAY = 5;
/**
 * The free plan answers 100,000 requests a day for ALL Workers of the account together, the
 * owner's websites included: past it those show an error page. The route takes half at most.
 */
export const CF_FREE_REQUESTS_A_DAY = 50_000;
/** The count of requests is saved this often, so a restart forgets few of them. */
const SAVE_EVERY = 500;

/** Cloudflare's own limit was reached: sending the piece again would only be refused again. */
export class CloudflareLimitError extends ProviderError {
  constructor(message: string) {
    super('unknown', message); // not a code that is retried
    this.name = 'CloudflareLimitError';
  }
}

/** What the route did on one UTC day. */
interface Day {
  day: string;
  requests: number;
  refusals: number;
  /** Set once the route stopped for the rest of that day. */
  stopped?: string;
}

export interface CloudflareStop {
  /** When the route goes on again, ISO. */
  until: string;
  reason: string;
}

export type CloudflarePlan = 'free' | 'paid';
export const CF_PIECE_FOR: Record<CloudflarePlan, number> = { free: 4 * 1024 * 1024, paid: 64 * 1024 * 1024 };
/**
 * On the free plan files up to this size are still checked by MD5: the Worker's JavaScript
 * MD5 of 1 MiB takes a few milliseconds, within the 10 ms the plan allows a request.
 */
export const CF_FREE_MD5_MAX = 1024 * 1024;

/**
 * Whether the Worker checks a file by MD5: always on Workers Paid, on the free plan only a
 * small file. Never when resumed: the state of the bytes sent before is not kept. Without
 * it a file is checked by size only, and a move keeps its original.
 */
export function cfChecksum(plan: CloudflarePlan, size: number, committedOffset: number): boolean {
  if (committedOffset !== 0) return false;
  return plan === 'paid' || size <= CF_FREE_MD5_MAX;
}

export interface CloudflareConfig {
  url: string;
  secret: string;
  plan: CloudflarePlan;
}

interface Saved {
  url: string;
  /** AES-256-GCM sealed, base64. */
  sealed: string;
  mask: string;
  /** Missing on routes saved before the choice existed: those were set up on the free plan. */
  plan?: CloudflarePlan;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}

export interface CloudflareView {
  url: string;
  secretMask: string;
  plan: CloudflarePlan;
}

/** The MD5 state that travels with each piece (see deploy/cloudflare/md5.mjs). */
export interface Md5State {
  h: number[];
  n: number;
}

export interface ChunkJob {
  url: string;
  key: string;
  nonce: string;
  size: number;
  offset: number;
  length: number;
  skip: number;
  uploadUrl: string;
  md5: Md5State | null;
}

export interface ChunkReply extends RawReply {
  md5?: Md5State | null;
  md5Hex?: string;
}

const CODES: ProviderErrorCode[] = ['network', 'server', 'rate_limited', 'quota_exceeded', 'not_found', 'unknown'];

/**
 * The Cloudflare route: a Cloudflare Worker that carries MEGA to Drive bytes, one piece
 * per request (deploy/cloudflare). Its address and secret are set in Settings and stored
 * here, the secret sealed. Changes work at once.
 */
export class CloudflareRoute {
  private readonly secretKey: Buffer;
  private cached: { at: number; value: CloudflareConfig | null } | null = null;
  private health: { at: number; ok: boolean; message: string; pending?: Promise<void> } = { at: 0, ok: false, message: '' };
  private day: Day | null = null;

  constructor(
    config: AppConfig,
    private readonly db: Db,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.secretKey = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  private async saved(): Promise<Saved | null> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY));
    return (row?.value as Saved | undefined) ?? null;
  }

  /** Read from the database at most once a minute, so a change made by the app reaches every process. */
  async config(): Promise<CloudflareConfig | null> {
    if (this.cached && Date.now() - this.cached.at < 60_000) return this.cached.value;
    const s = await this.saved();
    const value = s && !s.off ? { url: s.url, secret: this.open(s), plan: s.plan ?? 'free' } : null;
    this.cached = { at: Date.now(), value };
    return value;
  }

  private open(s: Saved): string {
    return openSecret(Buffer.from(s.sealed, 'base64'), this.secretKey).toString('utf8');
  }

  /** The saved secret was disabled, enabled or deleted: read it again now. */
  changed(): void {
    this.cached = null;
    this.health = { at: 0, ok: false, message: '' };
  }

  async view(): Promise<CloudflareView | null> {
    const s = await this.saved();
    return s ? { url: s.url, secretMask: s.mask, plan: s.plan ?? 'free' } : null;
  }

  /** Checks the Worker with the new values first: nothing is saved when it refuses. */
  async save(input: { url: string; secret?: string; plan: CloudflarePlan }, by: string): Promise<{ view: CloudflareView; message: string }> {
    const url = input.url.trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(url)) throw new Error('Enter the Worker address, starting with https://');
    const before = await this.saved();
    const secret = input.secret?.trim() || (before && this.open(before));
    if (!secret) throw new Error('Enter the secret');
    const check = await this.check({ url, secret });
    if (!check.ok) throw new Error(check.message);
    const value: Saved = { url, sealed: sealSecret(secret, this.secretKey).toString('base64'), mask: maskSecret(secret), plan: input.plan };
    if (before?.off && !input.secret?.trim()) value.off = true; // only a new secret switches it on again
    const changed = { value, updatedAt: new Date(), updatedBy: by };
    await this.db.insert(settings).values({ key: KEY, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
    this.cached = null;
    if (before && (before.plan ?? 'free') !== input.plan) {
      // Another plan has other limits: what was refused before says nothing now.
      this.day = { ...(await this.today()), refusals: 0, stopped: undefined };
      await this.saveDay(this.day);
    }
    this.health = { at: Date.now(), ok: true, message: check.message };
    return { view: (await this.view())!, message: check.message };
  }

  /** Today's counts, read from the database once and then kept here: only the app uses the Worker. */
  private async today(): Promise<Day> {
    const day = this.now().toISOString().slice(0, 10);
    if (!this.day) {
      const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, DAY));
      this.day ??= (row?.value as Day | undefined) ?? { day, requests: 0, refusals: 0 };
    }
    if (this.day.day !== day) this.day = { day, requests: 0, refusals: 0 };
    return this.day;
  }

  private async saveDay(d: Day): Promise<void> {
    const changed = { value: { ...d }, updatedAt: new Date() };
    await this.db.insert(settings).values({ key: DAY, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
  }

  /** Until when the route is stopped because a limit of Cloudflare's was reached, or null. */
  async stopped(): Promise<CloudflareStop | null> {
    const d = await this.today();
    if (!d.stopped) return null;
    return { until: new Date(Date.parse(`${d.day}T00:00:00Z`) + 24 * 3600_000).toISOString(), reason: d.stopped };
  }

  private async stop(d: Day, reason: string): Promise<void> {
    if (d.stopped) return;
    d.stopped = reason;
    await this.saveDay(d);
  }

  async check(cfg: { url: string; secret: string }): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await this.fetchImpl(`${cfg.url}/health`, {
        headers: { authorization: `Bearer ${cfg.secret}` },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      if (res.status === 401) return { ok: false, message: 'The Worker refused the secret' };
      if (!res.ok) return { ok: false, message: `The Worker answered ${res.status}` };
      const body = (await res.json().catch(() => null)) as { engine?: string; version?: string; colo?: string } | null;
      if (body?.engine !== 'cloudcopy-worker') return { ok: false, message: 'That address is not the Cloud Copy Worker' };
      return { ok: true, message: `Connected: Worker ${body.version ?? ''}${body.colo ? `, at Cloudflare ${body.colo}` : ''}`.trim() };
    } catch (err) {
      return { ok: false, message: `The Worker did not answer: ${(err as Error).message}` };
    }
  }

  /** Set up and answering. Asked at most every 30 seconds; the last answer is used meanwhile. */
  async online(): Promise<boolean> {
    const cfg = await this.config().catch(() => null);
    if (!cfg) return false;
    if (Date.now() - this.health.at > HEALTH_MS && !this.health.pending) {
      this.health.pending = this.check(cfg).then((r) => {
        this.health = { at: Date.now(), ok: r.ok, message: r.message };
      });
    }
    if (this.health.at === 0) await this.health.pending;
    return this.health.ok;
  }

  /** Ask the Worker to move one piece. Its errors come back as provider errors, as from the worker thread. */
  async chunk(job: ChunkJob, signal?: AbortSignal): Promise<ChunkReply> {
    const cfg = await this.config();
    if (!cfg) throw new ProviderError('unknown', 'The Cloudflare route is not set up: enter the Worker address and secret in Settings');
    const day = await this.today();
    if (!day.stopped && cfg.plan === 'free' && day.requests >= CF_FREE_REQUESTS_A_DAY) {
      await this.stop(day, `The route used its ${CF_FREE_REQUESTS_A_DAY.toLocaleString('en-IN')} requests for today`);
    }
    if (day.stopped) throw new CloudflareLimitError(`Cloudflare route stopped for today: ${day.stopped}`);
    if (++day.requests % SAVE_EVERY === 0) await this.saveDay(day);
    const timeout = AbortSignal.timeout(CHUNK_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(`${cfg.url}/chunk`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(job),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      throw new ProviderError('network', `Cloudflare Worker not reached: ${(err as Error).message}`);
    }
    if (res.status === 401) throw new ProviderError('unknown', 'The Cloudflare Worker refused the secret. Check it in Settings.');
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Cloudflare's own page when the Worker ran out of processor time (error 1102).
      if (/1102|exceeded (its )?(resource|cpu)/i.test(text)) {
        day.refusals++;
        if (day.refusals >= CF_REFUSALS_A_DAY) await this.stop(day, 'Cloudflare refused files for using more processor time than the plan allows');
        else await this.saveDay(day);
        throw new CloudflareLimitError(CF_CPU_ERROR);
      }
      // The account's requests for the day are used up: every Worker of it is refused.
      if (/\b1027\b/.test(text)) {
        await this.stop(day, 'The Cloudflare account used all its requests for today');
        throw new CloudflareLimitError(`Cloudflare route stopped for today: ${day.stopped}`);
      }
      throw new ProviderError(res.status >= 500 ? 'server' : 'network', `The Cloudflare Worker answered ${res.status}`);
    }
    const body = (await res.json().catch(() => null)) as
      | (ChunkReply & { ok: true })
      | { ok: false; code: string; message: string; retryAfterMs: number | null }
      | null;
    if (!body) throw new ProviderError('server', 'The Cloudflare Worker sent no answer');
    if (!body.ok) {
      const code = CODES.includes(body.code as ProviderErrorCode) ? (body.code as ProviderErrorCode) : 'unknown';
      throw new ProviderError(code, body.message, { retryAfterMs: body.retryAfterMs ?? undefined });
    }
    return body;
  }
}
