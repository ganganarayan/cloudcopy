import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, lt } from 'drizzle-orm';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { mcpConnections, users } from '../db/schema.js';
import type { AuthUser } from '../services/auth.service.js';

const CODE_MS = 5 * 60_000;
const ACCESS_SEC = 60 * 60;
/** Starts anew each time the app renews its access. */
const REFRESH_MS = 90 * 24 * 60 * 60_000;

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

/** HTTPS anywhere; plain HTTP only to the user's own computer, for apps that run there. */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
function isRedirectUri(v: string): boolean {
  if (!URL.canParse(v)) return false;
  const u = new URL(v);
  if (u.hash || u.username) return false;
  return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.includes(u.hostname));
}

export const registration = z.object({
  client_name: z.string().trim().min(1).max(100).default('An AI app'),
  redirect_uris: z.array(z.string().max(500).refine(isRedirectUri)).min(1).max(5),
});

/** What an AI app sends along when it asks the user for access. */
export const authorization = z.object({
  client_id: z.string().max(5000),
  redirect_uri: z.string().max(500),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2000).optional(),
});
export type Authorization = z.infer<typeof authorization>;

interface Client {
  name: string;
  redirectUris: string[];
}

export class OAuthError extends Error {
  constructor(
    readonly code: 'invalid_grant' | 'invalid_request' | 'unsupported_grant_type',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Lets an AI app such as Claude act for a user: the app registers itself, the user signs in
 * here and approves it, and the app gets a token. Only hashes of tokens are stored.
 */
export class McpOAuth {
  private readonly key: Buffer;
  /** Approved, but not traded in yet. In memory: they live for minutes, and the app is one process. */
  private readonly codes = new Map<string, { clientId: string; userId: string; redirectUri: string; challenge: string; until: number }>();

  constructor(
    config: AppConfig,
    private readonly db: Db,
  ) {
    this.key = createHmac('sha256', Buffer.from(config.CREDENTIALS_KEY, 'base64')).update('cloudcopy mcp client').digest();
  }

  // The client ID itself carries the registration, signed. Anyone may register, so nothing
  // is stored for it and nobody can fill the database that way.

  register(c: z.infer<typeof registration>): string {
    const body = Buffer.from(JSON.stringify([c.client_name, c.redirect_uris])).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }

  private client(id: string): Client | null {
    const [body = '', signature = ''] = id.split('.');
    const given = Buffer.from(signature);
    const right = Buffer.from(this.sign(body));
    if (given.length !== right.length || !timingSafeEqual(given, right)) return null;
    const [name, redirectUris] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as [string, string[]];
    return { name, redirectUris };
  }

  /** The app that asks, or null when it is unknown or wants the answer sent somewhere it did not register. */
  asking(a: Authorization): Client | null {
    const c = this.client(a.client_id);
    if (!c || !isRedirectUri(a.redirect_uri)) return null;
    if (c.redirectUris.includes(a.redirect_uri)) return c;
    // An app on the user's computer takes whatever port is free (RFC 8252).
    const anyPort = (v: string) => {
      const u = new URL(v);
      return u.protocol === 'http:' ? `${u.hostname}${u.pathname}${u.search}` : null;
    };
    const asked = anyPort(a.redirect_uri);
    return asked && c.redirectUris.some((r) => anyPort(r) === asked) ? c : null;
  }

  /** The user said yes. */
  approve(a: Authorization, userId: string): string {
    const now = Date.now();
    for (const [k, c] of this.codes) if (c.until < now) this.codes.delete(k);
    const code = secret();
    this.codes.set(sha256(code), {
      clientId: a.client_id,
      userId,
      redirectUri: a.redirect_uri,
      challenge: a.code_challenge,
      until: now + CODE_MS,
    });
    return code;
  }

  async exchange(p: { code: string; clientId: string; redirectUri: string; verifier: string }) {
    const key = sha256(p.code);
    const c = this.codes.get(key);
    this.codes.delete(key); // works once
    const client = this.client(p.clientId);
    if (!c || !client || c.until < Date.now() || c.clientId !== p.clientId || c.redirectUri !== p.redirectUri) {
      throw new OAuthError('invalid_grant', 'This code is not valid or has expired');
    }
    if (createHash('sha256').update(p.verifier).digest('base64url') !== c.challenge) {
      throw new OAuthError('invalid_grant', 'The code verifier is not right');
    }
    const t = newTokens();
    await this.db.delete(mcpConnections).where(lt(mcpConnections.refreshExpiresAt, new Date()));
    await this.db.insert(mcpConnections).values({ userId: c.userId, clientHash: sha256(c.clientId), clientName: client.name, ...t.row });
    return t.answer;
  }

  async renew(refreshToken: string, clientId: string) {
    const t = newTokens();
    const rows = await this.db
      .update(mcpConnections)
      .set(t.row)
      .where(
        and(
          eq(mcpConnections.refreshHash, sha256(refreshToken)),
          eq(mcpConnections.clientHash, sha256(clientId)),
          gt(mcpConnections.refreshExpiresAt, new Date()),
        ),
      )
      .returning({ id: mcpConnections.id });
    if (!rows[0]) throw new OAuthError('invalid_grant', 'This connection has ended. Connect again.');
    return t.answer;
  }

  /** Looked up on every call, so a disconnected app or a disabled user is out at once. */
  async userFor(accessToken: string): Promise<AuthUser | null> {
    const [row] = await this.db
      .select({ id: mcpConnections.id, user: { id: users.id, email: users.email, displayName: users.displayName, role: users.role } })
      .from(mcpConnections)
      .innerJoin(users, eq(users.id, mcpConnections.userId))
      .where(
        and(eq(mcpConnections.accessHash, sha256(accessToken)), gt(mcpConnections.accessExpiresAt, new Date()), eq(users.status, 'active')),
      )
      .limit(1);
    if (!row) return null;
    await this.db.update(mcpConnections).set({ lastUsedAt: new Date() }).where(eq(mcpConnections.id, row.id));
    return row.user;
  }

  list(userId: string) {
    return this.db
      .select({
        id: mcpConnections.id,
        name: mcpConnections.clientName,
        createdAt: mcpConnections.createdAt,
        lastUsedAt: mcpConnections.lastUsedAt,
      })
      .from(mcpConnections)
      .where(and(eq(mcpConnections.userId, userId), gt(mcpConnections.refreshExpiresAt, new Date())))
      .orderBy(desc(mcpConnections.createdAt));
  }

  async disconnect(userId: string, id: string): Promise<void> {
    await this.db.delete(mcpConnections).where(and(eq(mcpConnections.id, id), eq(mcpConnections.userId, userId)));
  }
}

function newTokens() {
  const [access, refresh] = [secret(), secret()];
  return {
    row: {
      accessHash: sha256(access),
      refreshHash: sha256(refresh),
      accessExpiresAt: new Date(Date.now() + ACCESS_SEC * 1000),
      refreshExpiresAt: new Date(Date.now() + REFRESH_MS),
    },
    answer: { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SEC, refresh_token: refresh },
  };
}
