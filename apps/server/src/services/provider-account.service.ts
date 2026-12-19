import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { MegaProvider } from '../providers/mega/mega.provider.js';
import { GDriveProvider } from '../providers/gdrive/gdrive.provider.js';
import { buildConsentUrl, type GoogleOAuthConfig } from '../providers/gdrive/oauth.js';
import { googleOAuthConfig } from '../providers/registry.js';
import { sealJson } from '../security/crypto.js';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { providerAccounts } from '../db/schema.js';

export interface AccountSummary {
  id: string;
  providerId: string;
  label: string;
  status: string;
  email: string;
  quotaTotal: number | null;
  quotaUsed: number | null;
}

/** How long the user may take at Google's consent screen. */
const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

/** Connects and persists provider accounts (credentials sealed at rest). */
export class ProviderAccountService {
  private readonly key: Buffer;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
  ) {
    this.key = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  async list(userId: string): Promise<AccountSummary[]> {
    const rows = await this.db.select().from(providerAccounts).where(eq(providerAccounts.userId, userId));
    return rows.map((r) => ({
      id: r.id,
      providerId: r.providerId,
      label: r.label,
      status: r.status,
      email: String((r.authMeta as Record<string, unknown>).email ?? ''),
      quotaTotal: r.quotaTotal,
      quotaUsed: r.quotaUsed,
    }));
  }

  /** Connect a MEGA account with email/password. Only the session is persisted. */
  async addMega(userId: string, label: string, email: string, password: string): Promise<AccountSummary> {
    const provider = new MegaProvider();
    const state = await provider.authenticate({ kind: 'password', email, password });
    const [row] = await this.db
      .insert(providerAccounts)
      .values({
        userId,
        providerId: 'mega',
        label: label || email,
        authBlob: sealJson(state, this.key),
        authMeta: state.meta,
        status: 'active',
      })
      .onConflictDoUpdate({
        target: [providerAccounts.userId, providerAccounts.providerId, providerAccounts.label],
        targetWhere: isNull(providerAccounts.tenantId),
        set: { authBlob: sealJson(state, this.key), authMeta: state.meta, status: 'active' },
      })
      .returning();
    return this.summary(row!);
  }

  driveConfig(): GoogleOAuthConfig {
    return googleOAuthConfig(this.config);
  }

  /** Begin the Drive OAuth flow; returns the Google consent URL. */
  startDriveConnect(userId: string): string {
    const body = `${userId}.${Date.now()}.${randomBytes(12).toString('hex')}`;
    return buildConsentUrl(this.driveConfig(), `${body}.${this.signState(body)}`);
  }

  /** Complete the Drive OAuth flow from the callback code+state. */
  async finishDriveConnect(userId: string, state: string, code: string): Promise<AccountSummary> {
    if (!this.isOwnState(userId, state)) throw new Error('Invalid or expired OAuth state');
    const provider = new GDriveProvider(this.driveConfig());
    const authState = await provider.authenticate({ kind: 'oauth_code', code, redirectUri: this.driveConfig().redirectUri });
    const label = String(authState.meta.email ?? 'Google Drive');
    const [row] = await this.db
      .insert(providerAccounts)
      .values({
        userId,
        providerId: 'gdrive',
        label,
        authBlob: sealJson(authState, this.key),
        authMeta: authState.meta,
        status: 'active',
      })
      .onConflictDoUpdate({
        target: [providerAccounts.userId, providerAccounts.providerId, providerAccounts.label],
        targetWhere: isNull(providerAccounts.tenantId),
        set: { authBlob: sealJson(authState, this.key), authMeta: authState.meta, status: 'active' },
      })
      .returning();
    return this.summary(row!);
  }

  /** Returns false when the account is not this user's. */
  async remove(userId: string, accountId: string): Promise<boolean> {
    const rows = await this.db
      .delete(providerAccounts)
      .where(and(eq(providerAccounts.id, accountId), eq(providerAccounts.userId, userId)))
      .returning({ id: providerAccounts.id });
    return rows.length > 0;
  }

  private summary(r: typeof providerAccounts.$inferSelect): AccountSummary {
    return {
      id: r.id,
      providerId: r.providerId,
      label: r.label,
      status: r.status,
      email: String((r.authMeta as Record<string, unknown>).email ?? ''),
      quotaTotal: r.quotaTotal,
      quotaUsed: r.quotaUsed,
    };
  }

  /**
   * The OAuth state is signed rather than remembered, so a restart while the user is at
   * Google does not lose it. It proves that this user started the flow, recently.
   */
  private signState(body: string): string {
    return createHmac('sha256', this.key).update(`cloudcopy oauth state:${body}`).digest('hex');
  }

  private isOwnState(userId: string, state: string): boolean {
    const cut = state.lastIndexOf('.');
    const body = state.slice(0, cut);
    const given = Buffer.from(state.slice(cut + 1));
    const wanted = Buffer.from(this.signState(body));
    if (cut < 0 || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return false;
    const [owner, at] = body.split('.');
    return owner === userId && Date.now() - Number(at) < OAUTH_STATE_TTL_MS;
  }
}
