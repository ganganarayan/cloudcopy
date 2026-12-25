import { eq, inArray } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { openSecret, sealSecret } from '../security/crypto.js';
import { parseTransferOptions, type TransferOptions } from '../engine/options.js';
import { bandsFromMb, bandsToMb, DEFAULT_BANDS } from '../engine/route-bands.js';

const GOOGLE = 'google.oauth';
const LIMITS = 'engine.limits';
const BANDS = 'engine.bands';
const defaultsKey = (userId: string) => `transfer.defaults:${userId}`;

/** Files at once. The memory budget can lower it. */
const MAX_FILES = 16;

interface SavedGoogle {
  clientId: string;
  /** AES-256-GCM sealed, base64. Empty once deleted. */
  secret: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}
/** The most Cloud Copy uploads into one Google account in 24 hours: 10 GB under Google's 750. */
export const MAX_DAILY_CAP_GB = 740;

export interface EngineLimits {
  maxFiles: number;
  dailyCapGb: number;
}
/** Where "Google, Oracle and Cloudflare, by file size" divides a transfer: up to smallMb Cloudflare, over bigMb Google, Oracle between. */
export interface SplitBands {
  smallMb: number;
  bigMb: number;
}

/** First and last 4 characters, so the owner can tell which secret is saved. Short ones show nothing. */
export function maskSecret(secret: string): string {
  const dots = '•'.repeat(8);
  return secret.length < 16 ? dots : `${secret.slice(0, 4)}${dots}${secret.slice(-4)}`;
}

/**
 * Settings the owner changes in the app. Saved values are written into the live config,
 * so they win over environment variables and work at once, without a restart.
 */
export class SettingsService {
  private readonly key: Buffer;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
    /** The transfers run on other machines, so this one's memory sets no limit. */
    private readonly remote = false,
  ) {
    this.key = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  /** Returns a warning when the saved Google secret cannot be read (the encryption key was changed). */
  async load(): Promise<string | null> {
    const rows = await this.db.select().from(settings).where(inArray(settings.key, [GOOGLE, LIMITS, BANDS]));
    const saved = new Map(rows.map((r) => [r.key, r.value]));
    const limits = saved.get(LIMITS) as EngineLimits | undefined;
    if (limits) this.applyLimits(limits);
    const bands = saved.get(BANDS) as SplitBands | undefined;
    this.config.engine.bands = bands ? bandsFromMb(bands.smallMb, bands.bigMb) : { ...DEFAULT_BANDS };
    const google = saved.get(GOOGLE) as SavedGoogle | undefined;
    if (!google) return null;
    if (!google.secret || google.off) {
      this.applyGoogle(google.clientId, undefined);
      return null;
    }
    try {
      const secret = openSecret(Buffer.from(google.secret, 'base64'), this.key).toString('utf8');
      this.applyGoogle(google.clientId, secret);
      return null;
    } catch {
      return 'the saved Google client secret cannot be read, enter it again in Settings';
    }
  }

  google() {
    const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: secret, PUBLIC_URL, PORT } = this.config;
    return {
      clientId: clientId ?? '',
      secretMask: secret ? maskSecret(secret) : null,
      redirectUri: `${PUBLIC_URL ?? `http://localhost:${PORT}`}/api/v1/accounts/gdrive/callback`,
    };
  }

  /** Without a new secret the saved one is kept, which only works for the same client ID. */
  async saveGoogle(clientId: string, newSecret: string | undefined, by: string): Promise<boolean> {
    const secret = newSecret ?? (clientId === this.config.GOOGLE_CLIENT_ID ? this.config.GOOGLE_CLIENT_SECRET : undefined);
    if (!secret) return false;
    const value: SavedGoogle = { clientId, secret: sealSecret(secret, this.key).toString('base64') };
    await this.put(GOOGLE, value, by);
    this.applyGoogle(clientId, secret);
    return true;
  }

  /**
   * Ask Google whether it knows this ID and secret, by trading in a made-up code: Google
   * checks the client first and only then complains about the code.
   */
  async checkGoogle(): Promise<'ok' | 'rejected' | 'redirect' | 'unknown'> {
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'cloudcopy-check',
          client_id: this.config.GOOGLE_CLIENT_ID ?? '',
          client_secret: this.config.GOOGLE_CLIENT_SECRET ?? '',
          redirect_uri: this.google().redirectUri,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const { error } = (await res.json()) as { error?: string };
      if (error === 'invalid_grant') return 'ok';
      if (error === 'invalid_client' || error === 'unauthorized_client') return 'rejected';
      if (error === 'redirect_uri_mismatch') return 'redirect';
    } catch {
      /* Google not reachable: nothing is known */
    }
    return 'unknown';
  }

  limits(): EngineLimits & { maxFilesAllowed: number } {
    const { maxFiles, destDailyCapBytes } = this.config.engine;
    return { maxFiles, dailyCapGb: destDailyCapBytes / 1e9, maxFilesAllowed: this.maxFilesHere() };
  }

  private maxFilesHere(): number {
    if (this.remote) return MAX_FILES;
    const { memoryBudgetMb, chunkSize } = this.config.engine;
    // Per file: one chunk being sent, one waiting, one being put together, and the download's own buffers.
    const fits = Math.floor((memoryBudgetMb * 1024 * 1024) / (4 * chunkSize));
    return Math.max(1, Math.min(MAX_FILES, fits));
  }

  bands(): SplitBands {
    return bandsToMb(this.config.engine.bands);
  }

  async saveBands(value: SplitBands, by: string): Promise<void> {
    if (!(value.smallMb > 0 && value.bigMb > value.smallMb)) throw new Error('The big-file limit must be above the small-file limit');
    await this.put(BANDS, value, by);
    this.config.engine.bands = bandsFromMb(value.smallMb, value.bigMb);
  }

  async saveLimits(value: EngineLimits, by: string): Promise<void> {
    await this.put(LIMITS, value, by);
    this.applyLimits(value);
  }

  /** What a new transfer starts with. Never "move": deleting originals is chosen each time. */
  async transferDefaults(userId: string): Promise<TransferOptions> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, defaultsKey(userId)));
    return { ...parseTransferOptions(row?.value), operation: 'copy' };
  }

  async saveTransferDefaults(userId: string, value: TransferOptions): Promise<void> {
    await this.put(defaultsKey(userId), { ...value, operation: 'copy' }, userId);
  }

  private applyGoogle(clientId: string, secret: string | undefined): void {
    this.config.GOOGLE_CLIENT_ID = clientId;
    this.config.GOOGLE_CLIENT_SECRET = secret;
  }

  private applyLimits(l: EngineLimits): void {
    this.config.engine.maxFiles = Math.min(l.maxFiles, this.maxFilesHere()); // a small server does fewer
    // Never above 740 GB: Google's 750 leaves 10 GB for the owner's own uploads into the same account.
    this.config.engine.destDailyCapBytes = Math.round(Math.min(l.dailyCapGb, MAX_DAILY_CAP_GB) * 1e9);
  }

  private async put(key: string, value: unknown, updatedBy: string): Promise<void> {
    const changed = { value, updatedAt: new Date(), updatedBy };
    await this.db.insert(settings).values({ key, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
  }
}
