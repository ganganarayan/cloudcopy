import { ServerWake } from '../src/services/server-wake.service.js';
import { CloudflareRoute } from '../src/services/cloudflare.service.js';
import { BillingService } from '../src/services/billing.service.js';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { jobs, providerAccounts, tenants, users, userSessions } from '../src/db/schema.js';
import { LogService } from '../src/services/log.service.js';
import { EventService } from '../src/services/event.service.js';
import { FlagsService } from '../src/services/flags.service.js';
import { ProviderAccountService } from '../src/services/provider-account.service.js';
import { MailService } from '../src/services/mail.service.js';
import { SettingsService } from '../src/services/settings.service.js';
import { AuthService } from '../src/services/auth.service.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { FileIndex } from '../src/services/file-index.service.js';
import { FilesService } from '../src/services/files.service.js';
import { TransferEngine } from '../src/engine/engine.js';
import { buildServer } from '../src/api/server.js';
import { TransferServers } from '../src/services/transfer-servers.service.js';

const PORT = 54331;
const MIGRATIONS = join(__dirname, '../src/db/migrations');
const config = loadConfig({
  DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
  CREDENTIALS_KEY: randomBytes(32).toString('base64'),
  LOG_LEVEL: 'silent',
} as NodeJS.ProcessEnv);
const admin = { displayName: 'Boss', email: 'Boss@Example.com', password: randomBytes(12).toString('hex') };

let pg: EmbeddedPostgres;
let dataDir: string;
let oldMigrations: string;
let handle: DbHandle;
let auth: AuthService;
let app: Awaited<ReturnType<typeof buildServer>>;
let log: LogService;
let ownerId: string;
let legacyAccountId: string;
let cookie: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-auth-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(config.DATABASE_URL);

  // A database as single-user versions left it: migrations 0000 to 0002 plus the placeholder owner.
  oldMigrations = mkdtempSync(join(tmpdir(), 'cloudcopy-mig-'));
  cpSync(MIGRATIONS, oldMigrations, { recursive: true });
  const journalPath = join(oldMigrations, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.entries = journal.entries.slice(0, 3);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrate(handle.db, { migrationsFolder: oldMigrations });
  await seedProviders(handle.db);
  const owner = await handle.db.execute(
    sql`INSERT INTO users (google_sub, email, role) VALUES ('local-owner', 'owner@cloudcopy.local', 'admin') RETURNING id`,
  );
  ownerId = owner.rows[0]!.id as string;
  const account = await handle.db.execute(
    sql`INSERT INTO provider_accounts (user_id, provider_id, label, auth_blob) VALUES (${ownerId}, 'mega', 'old', '\\x00') RETURNING id`,
  );
  legacyAccountId = account.rows[0]!.id as string;

  await runMigrations(handle.db);

  log = new LogService(handle.db, { level: 'silent' });
  const events = new EventService(handle.db);
  const bus = new ProgressBus();
  const metrics = createMetrics();
  auth = new AuthService(config, handle.db);
  const registry = new ProviderRegistry(config);
  const index = new FileIndex(handle.db, registry, log);
  app = await buildServer({
    index, files: new FilesService(handle.db, index, registry, log), wake: new ServerWake(config, handle.db, log, true), cloudflare: new CloudflareRoute(config, handle.db), billing: new BillingService(config, handle.db, async () => null),
    config, db: handle.db, log, events, flags: new FlagsService(handle.db), metrics,
    accounts: new ProviderAccountService(config, handle.db),
    engine: new TransferEngine(config, handle.db, log, events, bus, metrics),
    bus, auth, settings: new SettingsService(config, handle.db), mail: new MailService(config, handle.db),
  });
});

afterAll(async () => {
  await app?.close();
  await log?.close();
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(oldMigrations, { recursive: true, force: true });
});

const post = (url: string, payload: object, remoteAddress = '10.0.0.1') =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, payload, remoteAddress });
const get = (url: string, c?: string) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: c ? { cookie: c } : {} });

describe('super admin and logins', () => {
  it('closes every data route to strangers', async () => {
    for (const url of ['/accounts', '/jobs', `/jobs/${ownerId}/files`, `/accounts/${legacyAccountId}/browse`, '/accounts/gdrive/connect', '/servers', '/settings', '/users/pending', '/ws']) {
      expect((await get(url)).statusCode, url).toBe(401);
    }
    expect((await get('/accounts', 'cc_session=made-up')).statusCode).toBe(401);
    expect((await get('/auth/state')).json()).toEqual({ user: null, needsSetup: true });
  });

  it('refuses setup without the right code', async () => {
    expect((await post('/auth/setup', { ...admin, code: 'wrong' })).statusCode).toBe(403);
    expect(await auth.needsSetup()).toBe(true);
  });

  it('creates exactly one super admin, who inherits the old accounts', async () => {
    const results = await Promise.all([1, 2, 3].map(() => post('/auth/setup', { ...admin, code: auth.setupCode })));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    const ok = results.find((r) => r.statusCode === 200)!;
    expect(ok.json().user).toMatchObject({ id: ownerId, email: 'boss@example.com', role: 'super_admin' });
    const setCookie = String(ok.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly; SameSite=Lax/);
    cookie = setCookie.split(';')[0]!;
    const accounts = (await get('/accounts', cookie)).json().accounts;
    expect(accounts.map((a: { id: string }) => a.id)).toEqual([legacyAccountId]);
  });

  it('stores neither the password nor the cookie', async () => {
    const [u] = await handle.db.select().from(users).where(eq(users.id, ownerId));
    expect(u!.passwordHash).toMatch(/^scrypt\$/);
    const [s] = await handle.db.select().from(userSessions);
    expect(cookie).not.toContain(s!.tokenHash);
  });

  it('signs in and out', async () => {
    expect((await post('/auth/login', { email: admin.email, password: 'nope' })).statusCode).toBe(401);
    expect((await post('/auth/login', { email: 'nobody@example.com', password: 'nope' })).statusCode).toBe(401);
    const res = await post('/auth/login', { email: admin.email, password: admin.password });
    expect(res.statusCode).toBe(200);
    const c = String(res.headers['set-cookie']).split(';')[0]!;
    expect((await get('/jobs', c)).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie: c } });
    expect((await get('/jobs', c)).statusCode).toBe(401);
  });

  it('changes the password from a signed-in browser and signs out the others', async () => {
    const login = async (password: string) => post('/auth/login', { email: admin.email, password }, '10.0.0.5');
    const cookieOf = (r: { headers: Record<string, unknown> }) => String(r.headers['set-cookie']).split(';')[0]!;
    const set = (password: string, c?: string) =>
      app.inject({ method: 'PUT', url: '/api/v1/auth/password', payload: { password }, headers: c ? { cookie: c } : {} });
    const other = cookieOf(await login(admin.password));
    const next = randomBytes(12).toString('hex');
    expect((await set(next)).statusCode).toBe(401);
    expect((await set('short', cookie)).statusCode).toBe(400);
    expect((await set(next, cookie)).statusCode).toBe(200);
    expect((await get('/jobs', cookie)).statusCode).toBe(200);
    expect((await get('/jobs', other)).statusCode).toBe(401);
    expect((await login(admin.password)).statusCode).toBe(401);
    expect((await login(next)).statusCode).toBe(200);
    await set(admin.password, cookie);
  });

  it('resets a forgotten password with a one-time code', async () => {
    const at = '10.0.0.6';
    const console_ = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect((await post('/auth/forgot', { email: 'nobody@example.com' }, at)).json()).toEqual({ ok: true });
      expect(console_).not.toHaveBeenCalled();
      expect((await post('/auth/reset', { email: admin.email, code: '', password: admin.password }, at)).statusCode).toBe(400);
      const asked = await post('/auth/forgot', { email: admin.email }, at);
      expect(asked.json()).toEqual({ ok: true });
      const code = /code ([0-9a-f]{20})/.exec(String(console_.mock.calls[0]![0]))![1]!;
      
      const next = randomBytes(12).toString('hex');
      const reset = (c: string, password = next) => post('/auth/reset', { email: admin.email, code: c, password }, at);
      expect((await reset('0'.repeat(20))).statusCode).toBe(403);
      expect((await reset(code, 'short')).statusCode).toBe(400);
      const both = await Promise.all([reset(code), reset(code)]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 403]);
      expect((await get('/jobs', cookie)).statusCode).toBe(401); // every older browser is signed out
      cookie = String(both.find((r) => r.statusCode === 200)!.headers['set-cookie']).split(';')[0]!;
      expect((await post('/auth/login', { email: admin.email, password: next }, at)).statusCode).toBe(200);

      const late = (await auth.requestReset(admin.email))!;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
      expect(await auth.resetPassword({ email: admin.email, code: late, password: next })).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
    await auth.setPassword(ownerId, admin.password, cookie.split('=')[1]!);
  });

  it('emails the code once an SMTP login is saved, whatever the login name is', async () => {
    const at = '10.0.0.7';
    const sent: { user: string; pass: string; from: string; to: string; text: string }[] = [];
    let fails = false;
    const mail = new MailService(config, handle.db, async (smtp, m) => {
      if (fails) throw new Error('535 refused');
      sent.push({ user: smtp.user, pass: smtp.pass, from: m.from, to: m.to, text: m.text });
    });
    const console_ = vi.spyOn(console, 'log').mockImplementation(() => {});
    const was = app.ctx.mail;
    app.ctx.mail = mail;
    try {
      const details = { host: 'smtp.example.com', port: 465, user: 'emailapikey', from: 'Cloud Copy <support@any-domain.example>', testTo: 'me@example.com' };
      const put = (payload: object, c = cookie) =>
        app.inject({ method: 'PUT', url: '/api/v1/settings/mail', payload, headers: { cookie: c }, remoteAddress: at });
      expect((await put({ ...details, pass: 'a-long-secret-token' }, '')).statusCode).toBe(401);
      expect((await put(details)).statusCode).toBe(400); // no password yet
      fails = true;
      expect((await put({ ...details, pass: 'wrong' })).json().message).toContain('535 refused');
      expect(await mail.configured()).toBe(false); // a failed test saves nothing
      fails = false;
      const ok = await put({ ...details, pass: 'a-long-secret-token' });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).not.toContain('a-long-secret-token');
      expect(sent[0]).toMatchObject({ user: 'emailapikey', from: details.from, to: 'me@example.com' });
      expect((await put({ ...details, port: 587 })).statusCode).toBe(200); // keeps the saved password
      expect(sent[1]!.pass).toBe('a-long-secret-token');

      const key = (step: string) => app.inject({ method: 'POST', url: `/api/v1/settings/keys/mail/${step}`, headers: { cookie } });
      await key('disable');
      expect(await mail.configured()).toBe(false);
      await expect(mail.send({ to: 'x@example.com', subject: 's', text: 't' })).rejects.toThrow('disabled');
      expect((await key('reveal')).json()).toEqual({ value: 'a-long-secret-token' });
      await key('enable');
      expect(await mail.configured()).toBe(true);

      expect((await post('/auth/forgot', { email: 'nobody@example.com' }, at)).json()).toEqual({ ok: true, byEmail: true });
      expect((await post('/auth/forgot', { email: admin.email }, at)).json()).toEqual({ ok: true, byEmail: true });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2]).toMatchObject({ to: admin.email, text: expect.stringMatching(/[0-9a-f]{20}/) });
      expect(console_).not.toHaveBeenCalled();
      fails = true;
      await post('/auth/forgot', { email: admin.email }, at);
      await vi.waitFor(() => expect(console_).toHaveBeenCalledTimes(1)); // still reachable when email is down
    } finally {
      await mail.remove();
      app.ctx.mail = was;
      vi.restoreAllMocks();
    }
  });

  it('stops guessing after 10 failures from one address', async () => {
    for (let i = 0; i < 10; i++) await post('/auth/login', { email: admin.email, password: 'nope' }, '10.0.0.9');
    expect((await post('/auth/login', { email: admin.email, password: admin.password }, '10.0.0.9')).statusCode).toBe(429);
    expect((await post('/auth/login', { email: admin.email, password: admin.password }, '10.0.0.8')).statusCode).toBe(200);
  });

  it("hides another user's accounts and jobs", async () => {
    const [other] = await handle.db.insert(users).values({ email: 'other@example.com' }).returning();
    const [account] = await handle.db
      .insert(providerAccounts)
      .values({ userId: other!.id, providerId: 'mega', label: 'theirs', authBlob: Buffer.from('x') })
      .returning();
    const [job] = await handle.db
      .insert(jobs)
      .values({ userId: other!.id, name: 'j', sourceAccountId: account!.id, destAccountId: account!.id, sourceSelection: [], destFolderId: 'root' })
      .returning();
    expect((await get(`/jobs/${job!.id}`, cookie)).statusCode).toBe(404);
    expect((await get(`/jobs/${job!.id}/files`, cookie)).statusCode).toBe(404);
    const cancel = await app.inject({ method: 'POST', url: `/api/v1/jobs/${job!.id}/cancel`, headers: { cookie } });
    expect(cancel.statusCode).toBe(404);
    const create = await app.inject({
      method: 'POST', url: '/api/v1/jobs', headers: { cookie },
      payload: { name: 'x', sourceAccountId: account!.id, destAccountId: legacyAccountId, sourceSelection: [{ nodeId: 'n', path: 'p', isFolder: false }], destFolderId: 'root' },
    });
    expect(create.statusCode).toBe(404);
  });

  it('lets someone sign up, but in only after the super admin approves', async () => {
    const person = { displayName: 'New', email: 'New@Example.com', password: randomBytes(12).toString('hex') };
    const at = '10.0.0.7';
    const asAdmin = (url: string) => app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { cookie } });
    expect((await post('/auth/signup', { ...person, password: 'short' }, at)).statusCode).toBe(400);
    const first = await post('/auth/signup', { ...person, role: 'super_admin', status: 'active' }, at);
    expect(first.json()).toEqual({ ok: true });
    // Same answer for a known email, and the existing login is untouched.
    expect((await post('/auth/signup', { ...person, email: admin.email }, at)).json()).toEqual({ ok: true });
    expect((await post('/auth/login', admin, at)).statusCode).toBe(200);

    expect((await post('/auth/login', person, at)).statusCode).toBe(403);
    expect((await post('/auth/login', { ...person, password: 'wrong' }, at)).statusCode).toBe(401);

    const pending = (await get('/users/pending', cookie)).json().users;
    expect(pending.map((u: { email: string }) => u.email)).toEqual(['new@example.com']);
    expect((await asAdmin(`/users/${ownerId}/decline`)).statusCode).toBe(404); // only waiting ones
    expect((await asAdmin(`/users/${pending[0].id}/approve`)).statusCode).toBe(200);

    const login = await post('/auth/login', person, at);
    expect(login.json().user.role).toBe('user');
    const theirs = String(login.headers['set-cookie']).split(';')[0]!;
    expect((await get('/accounts', theirs)).json()).toEqual({ accounts: [] });
    expect((await get('/users/pending', theirs)).statusCode).toBe(403);
    expect((await get('/settings', theirs)).json()).toMatchObject({ google: null, limits: null });
    expect((await get('/settings', theirs)).json().keys).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/v1/settings/keys/mail/reveal', headers: { cookie: theirs } })).statusCode).toBe(403);
    for (const url of ['/settings/google', '/settings/limits']) {
      expect((await app.inject({ method: 'PUT', url: `/api/v1${url}`, headers: { cookie: theirs }, payload: {} })).statusCode, url).toBe(403);
    }
  });

  it('keeps Google keys and limits from Settings, encrypted, and never shows the secret', async () => {
    const put = (url: string, payload: object) => app.inject({ method: 'PUT', url: `/api/v1${url}`, headers: { cookie }, payload });
    const google = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const clientId = '123-abc.apps.googleusercontent.com';
    const secret = `GOCSPX-${randomBytes(12).toString('hex')}WXYZ`;
    try {
      expect((await get('/accounts/gdrive/connect', cookie)).json().message).toContain('Settings');
      expect((await put('/settings/google', { clientId })).statusCode).toBe(400); // no secret yet
      expect((await put('/settings/google', { clientId: 'nope', clientSecret: secret })).statusCode).toBe(400);

      const saved = await put('/settings/google', { clientId, clientSecret: secret });
      expect(saved.json().check).toBe('ok');
      expect(saved.json().google.secretMask).toBe(`GOCS${'\u2022'.repeat(8)}WXYZ`);
      expect(saved.body).not.toContain(secret);
      expect((await get('/settings', cookie)).body).not.toContain(secret);
      const rows = await handle.db.execute(sql`SELECT value::text AS v FROM settings`);
      expect(JSON.stringify(rows.rows)).not.toContain(secret);
      expect((await get('/accounts/gdrive/connect', cookie)).json().url).toContain(clientId); // at once, no restart

      expect((await put('/settings/google', { clientId })).statusCode).toBe(200); // secret kept
      expect((await put('/settings/google', { clientId: `9${clientId}` })).statusCode).toBe(400); // another client needs its own

      // The four buttons: view and copy (reveal), disable or enable, delete.
      const key = (step: string, c = cookie) => app.inject({ method: 'POST', url: `/api/v1/settings/keys/google/${step}`, headers: { cookie: c } });
      const listed = async () => (await get('/settings', cookie)).json().keys;
      expect((await key('reveal', '')).statusCode).toBe(401);
      expect((await key('reveal')).json()).toEqual({ value: secret });
      expect((await key('print')).statusCode).toBe(404);
      expect((await key('disable')).statusCode).toBe(200);
      expect(await listed()).toMatchObject([{ id: 'google', off: true, mask: expect.stringMatching(/^GOCS.*WXYZ$/) }]);
      expect((await get('/accounts/gdrive/connect', cookie)).json().message).toContain('Settings'); // as if it were not set
      expect((await key('reveal')).json()).toEqual({ value: secret }); // still there
      expect((await key('enable')).statusCode).toBe(200);
      expect((await get('/accounts/gdrive/connect', cookie)).json().url).toContain(clientId);
      expect((await key('delete')).statusCode).toBe(200);
      expect(await listed()).toEqual([]);
      expect((await key('reveal')).statusCode).toBe(400);
      const inEnv = loadConfig({ DATABASE_URL: config.DATABASE_URL, CREDENTIALS_KEY: config.CREDENTIALS_KEY, GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: 'from-env' } as NodeJS.ProcessEnv);
      await new SettingsService(inEnv, handle.db).load();
      expect(inEnv.GOOGLE_CLIENT_SECRET).toBeUndefined(); // deleted is deleted
      expect((await put('/settings/google', { clientId, clientSecret: secret })).statusCode).toBe(200);
    } finally {
      google.mockRestore();
    }

    expect((await put('/settings/limits', { maxFiles: 99, dailyCapGb: 730 })).statusCode).toBe(400);
    expect((await put('/settings/limits', { maxFiles: 7, dailyCapGb: 500 })).statusCode).toBe(200);
    expect((await put('/settings/transfer-defaults', { conflictPolicy: 'ask', operation: 'move' })).statusCode).toBe(200);
    expect((await get('/settings', cookie)).json().transferDefaults).toMatchObject({ conflictPolicy: 'ask', operation: 'copy' });

    const env = (key: string) => loadConfig({ DATABASE_URL: config.DATABASE_URL, CREDENTIALS_KEY: key } as NodeJS.ProcessEnv);
    const restarted = env(config.CREDENTIALS_KEY);
    expect(await new SettingsService(restarted, handle.db).load()).toBeNull();
    expect(restarted.GOOGLE_CLIENT_SECRET).toBe(secret);
    expect(restarted.engine).toMatchObject({ maxFiles: 7, destDailyCapBytes: 500e9 });
    // A changed encryption key must not stop the server from starting.
    expect(await new SettingsService(env(randomBytes(32).toString('base64')), handle.db).load()).toContain('enter it again');
  });

  it('remembers the chosen transfer server and tells which ones are connected', async () => {
    const put = (kind: string) => app.inject({ method: 'PUT', url: '/api/v1/servers/selected', headers: { cookie }, payload: { kind } });
    expect((await get('/servers', cookie)).json().selected).toBe('google');
    // Hostinger is the default from the moment it first connects.
    await new TransferServers(handle.db).report('hostinger', 'abc');
    expect((await get('/servers', cookie)).json().selected).toBe('hostinger');
    await handle.db.execute(sql`DELETE FROM transfer_servers`);
    expect((await put('azure')).statusCode).toBe(400);
    expect((await put('oracle')).json().selected).toBe('oracle');
    expect((await get('/servers', cookie)).json().selected).toBe('oracle');

    const servers = new TransferServers(handle.db);
    const online = async () => (await servers.list()).filter((s) => s.online).map((s) => s.kind);
    expect(await online()).toEqual([]);
    await servers.report('oracle', 'abc');
    expect(await online()).toEqual(['oracle']);
    await handle.db.execute(sql`UPDATE transfer_servers SET last_seen_at = now() - interval '5 minutes'`);
    expect(await online()).toEqual([]);
  });

  it('locks out a disabled user at once', async () => {
    await handle.db.update(users).set({ status: 'disabled' }).where(eq(users.id, ownerId));
    expect((await get('/accounts', cookie)).statusCode).toBe(401);
    await handle.db.update(users).set({ status: 'active' }).where(eq(users.id, ownerId));
  });
});

describe('tenant schema', () => {
  it('lets one person connect the same account once per tenant and once at platform level', async () => {
    const rows = await handle.db.insert(tenants).values([{ slug: 'a', name: 'A' }, { slug: 'b', name: 'B' }]).returning();
    const add = (tenantId: string | null) =>
      handle.db.insert(providerAccounts).values({ userId: ownerId, tenantId, providerId: 'gdrive', label: 'same', authBlob: Buffer.from('x') });
    for (const id of [null, rows[0]!.id, rows[1]!.id]) {
      await add(id);
      await expect(add(id)).rejects.toThrow();
    }
  });
});
