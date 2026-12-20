import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, lt, ne, sql } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { users, userSessions } from '../db/schema.js';
import { hashPassword, verifyPassword } from '../security/password.js';

export const SESSION_DAYS = 30;

/** google_sub of the placeholder owner that single-user versions created. */
const LEGACY_OWNER_SUB = 'local-owner';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string | null;
  role: 'super_admin' | 'user';
}

/** A one-time code for a forgotten password works for at least this long, and at most twice as long. */
export const RESET_MINUTES = 30;

/** Sign-ups waiting at once, so a bot cannot fill the table. */
const MAX_PENDING = 50;

const publicUser = {
  id: users.id,
  email: users.email,
  displayName: users.displayName,
  role: users.role,
};

const sha256 = (v: string) => createHash('sha256').update(v).digest();

export class AuthService {
  /**
   * Proves that whoever creates the first super admin can read the server console.
   * Derived from CREDENTIALS_KEY so it survives restarts without being stored.
   */
  readonly setupCode: string;
  /** Compared against when the email is unknown, so timing does not reveal who has a login. */
  private readonly decoyHash = hashPassword(randomBytes(16).toString('hex'));
  /** Sessions inside this process, for an AI app's call that goes through our own API. Never stored or sent out. */
  private readonly lent = new Map<string, AuthUser>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
  ) {
    this.setupCode = createHmac('sha256', Buffer.from(config.CREDENTIALS_KEY, 'base64'))
      .update('cloudcopy super admin setup')
      .digest('hex')
      .slice(0, 20);
  }

  async needsSetup(): Promise<boolean> {
    const rows = await this.db.select({ id: users.id }).from(users).where(eq(users.role, 'super_admin')).limit(1);
    return rows.length === 0;
  }

  checkSetupCode(code: string): boolean {
    return timingSafeEqual(sha256(code.trim().toLowerCase()), sha256(this.setupCode));
  }

  /**
   * Create the first super admin. Takes over the single-user owner row when there
   * is one, so accounts and jobs made before logins existed stay with them.
   * Returns null when a super admin already exists.
   */
  async createFirstSuperAdmin(input: { email: string; password: string; displayName: string }): Promise<AuthUser | null> {
    const values = {
      email: input.email.toLowerCase(),
      displayName: input.displayName,
      passwordHash: await hashPassword(input.password),
      role: 'super_admin' as const,
      status: 'active' as const,
      googleSub: null,
    };
    return this.db.transaction(async (tx) => {
      // Two setups at once must not both succeed.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('cloudcopy_super_admin_setup'))`);
      const existing = await tx.select({ id: users.id }).from(users).where(eq(users.role, 'super_admin')).limit(1);
      if (existing[0]) return null;
      const [claimed] = await tx.update(users).set(values).where(eq(users.googleSub, LEGACY_OWNER_SUB)).returning(publicUser);
      if (claimed) return claimed;
      const [created] = await tx.insert(users).values(values).returning(publicUser);
      return created!;
    });
  }

  /**
   * Ask for a login. It works once the super admin approves it. Says nothing about
   * whether the email was already known. Returns false when too many are waiting.
   */
  async signUp(input: { email: string; password: string; displayName: string }): Promise<boolean> {
    const passwordHash = await hashPassword(input.password);
    if ((await this.db.$count(users, eq(users.status, 'pending'))) >= MAX_PENDING) return false;
    await this.db
      .insert(users)
      .values({ email: input.email.toLowerCase(), displayName: input.displayName, passwordHash, role: 'user', status: 'pending' })
      .onConflictDoNothing();
    return true;
  }

  async pendingUsers() {
    return this.db
      .select({ id: users.id, email: users.email, displayName: users.displayName, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.status, 'pending'))
      .orderBy(users.createdAt);
  }

  async approve(id: string): Promise<boolean> {
    const rows = await this.db
      .update(users)
      .set({ status: 'active' })
      .where(and(eq(users.id, id), eq(users.status, 'pending')))
      .returning({ id: users.id });
    return rows.length > 0;
  }

  /** Removes the request, so nothing is kept about someone who was declined. */
  async decline(id: string): Promise<boolean> {
    const rows = await this.db
      .delete(users)
      .where(and(eq(users.id, id), eq(users.status, 'pending')))
      .returning({ id: users.id });
    return rows.length > 0;
  }

  /** 'pending' is told only to someone who knows the password. */
  async verifyLogin(email: string, password: string): Promise<AuthUser | 'pending' | null> {
    const [row] = await this.db
      .select({ ...publicUser, passwordHash: users.passwordHash, status: users.status })
      .from(users)
      .where(eq(users.email, email.toLowerCase()))
      .limit(1);
    const ok = await verifyPassword(password, row?.passwordHash ?? (await this.decoyHash));
    if (!row || !row.passwordHash || !ok) return null;
    if (row.status === 'pending') return 'pending';
    if (row.status !== 'active') return null;
    return { id: row.id, email: row.email, displayName: row.displayName, role: row.role };
  }

  /** Returns the cookie value. Only its hash is stored. */
  async startSession(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.db.delete(userSessions).where(lt(userSessions.expiresAt, now));
    await this.db.insert(userSessions).values({
      tokenHash: sha256(token).toString('hex'),
      userId,
      expiresAt: new Date(now.getTime() + SESSION_DAYS * 86_400_000),
    });
    await this.db.update(users).set({ lastLoginAt: now }).where(eq(users.id, userId));
    return token;
  }

  /** A session for the length of one call. The caller has checked who the user is. */
  lend(user: AuthUser): { token: string; end: () => void } {
    const token = randomBytes(32).toString('base64url');
    this.lent.set(token, user);
    return { token, end: () => void this.lent.delete(token) };
  }

  async userForSession(token: string): Promise<AuthUser | null> {
    const lent = this.lent.get(token);
    if (lent) return lent;
    const [row] = await this.db
      .select(publicUser)
      .from(userSessions)
      .innerJoin(users, eq(users.id, userSessions.userId))
      .where(
        and(
          eq(userSessions.tokenHash, sha256(token).toString('hex')),
          gt(userSessions.expiresAt, new Date()),
          eq(users.status, 'active'),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** A one-time code for a forgotten password, or null when no active login has this email. */
  async requestReset(email: string): Promise<string | null> {
    const row = await this.resettable(email);
    return row && this.resetCode(row.user.id, row.passwordHash, 0);
  }

  /** Sets the new password and signs out every browser. Null when the code is wrong, used or too old. */
  async resetPassword(input: { email: string; code: string; password: string }): Promise<AuthUser | null> {
    const row = await this.resettable(input.email);
    if (!row) return null;
    const given = sha256(input.code.trim().toLowerCase());
    const matches = [0, 1].some((age) => timingSafeEqual(given, sha256(this.resetCode(row.user.id, row.passwordHash, age))));
    if (!matches) return null;
    const passwordHash = await hashPassword(input.password);
    return this.db.transaction(async (tx) => {
      // Only while the old password is still there, so two calls cannot share one code.
      const changed = await tx
        .update(users)
        .set({ passwordHash })
        .where(and(eq(users.id, row.user.id), eq(users.passwordHash, row.passwordHash)))
        .returning({ id: users.id });
      if (!changed[0]) return null;
      await tx.delete(userSessions).where(eq(userSessions.userId, row.user.id));
      return row.user;
    });
  }

  /**
   * Derived, not stored, so it survives a restart or the app going to sleep. The saved
   * password hash is part of it: once the password changes, the code stops working.
   */
  private resetCode(userId: string, passwordHash: string, age: number): string {
    const period = Math.floor(Date.now() / (RESET_MINUTES * 60_000)) - age;
    return createHmac('sha256', Buffer.from(this.config.CREDENTIALS_KEY, 'base64'))
      .update(`cloudcopy password reset|${userId}|${passwordHash}|${period}`)
      .digest('hex')
      .slice(0, 20);
  }

  private async resettable(email: string): Promise<{ user: AuthUser; passwordHash: string } | null> {
    const [row] = await this.db
      .select({ ...publicUser, passwordHash: users.passwordHash })
      .from(users)
      .where(and(eq(users.email, email.toLowerCase()), eq(users.status, 'active')))
      .limit(1);
    if (!row?.passwordHash) return null;
    const { passwordHash, ...user } = row;
    return { user, passwordHash };
  }

  /** Signs out every other browser, in case someone else knew the old password. */
  async setPassword(userId: string, password: string, currentSession: string): Promise<void> {
    const passwordHash = await hashPassword(password);
    await this.db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash }).where(eq(users.id, userId));
      await tx
        .delete(userSessions)
        .where(and(eq(userSessions.userId, userId), ne(userSessions.tokenHash, sha256(currentSession).toString('hex'))));
    });
  }

  async endSession(token: string): Promise<void> {
    await this.db.delete(userSessions).where(eq(userSessions.tokenHash, sha256(token).toString('hex')));
  }
}
