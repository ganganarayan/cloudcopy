import { ServerWake } from '../src/services/server-wake.service.js';
import { CloudflareRoute } from '../src/services/cloudflare.service.js';
import { BillingService } from '../src/services/billing.service.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { eq } from 'drizzle-orm';
import type { CloudProvider } from '@cloudcopy/provider-sdk';
import { loadConfig } from '../src/config.js';
import { createDb, type DbHandle } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { seedProviders } from '../src/db/seed.js';
import { accountIndex, cloudNodes, jobFiles, jobs, mcpConnections, providerAccounts, users } from '../src/db/schema.js';
import { LogService } from '../src/services/log.service.js';
import { EventService } from '../src/services/event.service.js';
import { FlagsService } from '../src/services/flags.service.js';
import { ProviderAccountService } from '../src/services/provider-account.service.js';
import { MailService } from '../src/services/mail.service.js';
import { SettingsService } from '../src/services/settings.service.js';
import { AuthService } from '../src/services/auth.service.js';
import { FileIndex } from '../src/services/file-index.service.js';
import { FilesService } from '../src/services/files.service.js';
import { createMetrics } from '../src/observability/metrics.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { TransferEngine } from '../src/engine/engine.js';
import { buildServer } from '../src/api/server.js';
import { FakeRegistry } from './fakes.js';

const PORT = 54339;
const config = loadConfig({
  DATABASE_URL: `postgres://postgres:postgres@localhost:${PORT}/cloudcopy_test`,
  CREDENTIALS_KEY: randomBytes(32).toString('base64'),
  LOG_LEVEL: 'silent',
} as NodeJS.ProcessEnv);

let pg: EmbeddedPostgres;
let dataDir: string;
let handle: DbHandle;
let log: LogService;
let app: Awaited<ReturnType<typeof buildServer>>;
let cookie: string;
let userId: string;
let mega: string;
let drive: string;
let theirs: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'cloudcopy-mcp-'));
  pg = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port: PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('cloudcopy_test');
  handle = createDb(config.DATABASE_URL);
  const { db } = handle;
  await runMigrations(db);
  await seedProviders(db);

  const people = await db.insert(users).values([{ email: 'me@example.com' }, { email: 'other@example.com' }]).returning();
  userId = people[0]!.id;
  const account = (user: string, providerId: string) => ({ userId: user, providerId, label: `${providerId} one`, authBlob: Buffer.from('x') });
  const rows = await db
    .insert(providerAccounts)
    .values([account(userId, 'mega'), account(userId, 'gdrive'), account(people[1]!.id, 'mega')])
    .returning();
  [mega, drive, theirs] = rows.map((r) => r.id) as [string, string, string];
  for (const accountId of [mega, drive]) {
    await db.insert(accountIndex).values({ accountId, rootId: 'top', finishedAt: new Date() });
    await db.insert(cloudNodes).values([
      { accountId, nodeId: 'top', name: 'Cloud', isFolder: true, sizeBytes: 5000, fileCount: 2, gen: 1 },
      { accountId, nodeId: 'photos', parentId: 'top', name: 'Photos', isFolder: true, sizeBytes: 5000, fileCount: 2, gen: 1 },
      { accountId, nodeId: 'a', parentId: 'photos', name: 'a.jpg', isFolder: false, sizeBytes: 2000, gen: 1 },
      { accountId, nodeId: 'b', parentId: 'photos', name: 'b.jpg', isFolder: false, sizeBytes: 3000, gen: 1 },
    ]);
  }

  log = new LogService(db, { level: 'silent' });
  const events = new EventService(db);
  const bus = new ProgressBus();
  const metrics = createMetrics();
  const registry = new FakeRegistry(new Map<string, CloudProvider>());
  const index = new FileIndex(db, registry, log);
  const auth = new AuthService(config, db);
  const engine = new TransferEngine(config, db, log, events, bus, metrics, registry);
  // What the tools ask for is tested here, not the copying itself.
  engine['prepare' as never] = (() => {}) as never;
  cookie = `cc_session=${await auth.startSession(userId)}`;
  app = await buildServer({
    config, db, log, events, flags: new FlagsService(db), metrics, accounts: new ProviderAccountService(config, db),
    engine, bus, auth, settings: new SettingsService(config, db), mail: new MailService(config, db), index, files: new FilesService(db, index, registry, log), wake: new ServerWake(config, db, log, true), cloudflare: new CloudflareRoute(config, db), billing: new BillingService(config, db, async () => null),
  });
});

afterAll(async () => {
  await app?.close();
  await log?.close();
  await handle?.pool.end();
  await pg?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const verifier = randomBytes(32).toString('base64url');
const post = (url: string, payload: object, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url, payload, headers });
const form = (fields: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url: '/oauth/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(fields).toString(),
  });
const register = async (uri = CALLBACK) =>
  (await post('/oauth/register', { client_name: 'Claude', redirect_uris: [uri], scope: 'x' })).json().client_id as string;
const asking = (client_id: string, redirect_uri = CALLBACK) => ({
  client_id,
  redirect_uri,
  response_type: 'code',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  state: 'xyz',
  resource: 'https://example.com/mcp',
});
async function connect() {
  const client_id = await register();
  const res = await post('/api/v1/mcp/decide', { ...asking(client_id), allow: true }, { cookie });
  const code = new URL(res.json().redirectTo).searchParams.get('code')!;
  const fields = { grant_type: 'authorization_code', client_id, code, redirect_uri: CALLBACK, code_verifier: verifier };
  return { client_id, fields, tokens: (await form(fields)).json() as { access_token: string; refresh_token: string } };
}
const rpc = (token: string, method: string, params?: object, id: number | undefined = 1) =>
  post('/mcp', { jsonrpc: '2.0', id, method, params }, { authorization: `Bearer ${token}` });
async function use(token: string, name: string, args: object = {}) {
  const { result } = (await rpc(token, 'tools/call', { name, arguments: args })).json();
  const text = result.content[0].text as string;
  return { isError: result.isError as boolean, text, data: /^[[{]/.test(text) ? JSON.parse(text) : null };
}

describe('sign-in for AI apps', () => {
  it('tells a stranger where to sign in', async () => {
    const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { host: 'cc.example' });
    expect(res.statusCode).toBe(401);
    const url = /resource_metadata="([^"]+)"/.exec(String(res.headers['www-authenticate']))![1]!;
    const resource = (await app.inject({ url: new URL(url).pathname, headers: { host: 'cc.example', 'x-forwarded-proto': 'https' } })).json();
    expect(resource).toMatchObject({ resource: 'https://cc.example/mcp', authorization_servers: ['https://cc.example'] });
    const server = (await app.inject({ url: '/.well-known/oauth-authorization-server', headers: { host: 'cc.example' } })).json();
    expect(server.code_challenge_methods_supported).toEqual(['S256']);
    expect((await app.inject({ url: '/mcp' })).statusCode).toBe(405);
  });

  it('sends the answer only to an address the app registered', async () => {
    for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'https://a.example/#x']) {
      expect((await post('/oauth/register', { redirect_uris: [bad] })).statusCode, bad).toBe(400);
    }
    const id = await register();
    const ask = (a: object, headers: Record<string, string> = { cookie }) => post('/api/v1/mcp/asking', a, headers);
    expect((await ask(asking(id))).json()).toEqual({ name: 'Claude', host: 'claude.ai' });
    expect((await ask(asking(id), {})).statusCode).toBe(401); // not signed in
    expect((await ask(asking(id, 'https://evil.example/cb'))).statusCode).toBe(400);
    expect((await ask(asking(`${id}x`))).statusCode).toBe(400);
    expect((await ask(asking('made-up'))).statusCode).toBe(400);
    expect((await ask({ ...asking(id), code_challenge_method: 'plain' })).statusCode).toBe(400);
    expect((await post('/api/v1/mcp/decide', { ...asking(id, 'https://evil.example/cb'), allow: true }, { cookie })).statusCode).toBe(400);
    const local = await register('http://localhost:1234/callback');
    expect((await ask(asking(local, 'http://localhost:5678/callback'))).statusCode).toBe(200);
    expect((await ask(asking(local, 'http://localhost:5678/other'))).statusCode).toBe(400);
  });

  it('gives no code when the user says no', async () => {
    const res = await post('/api/v1/mcp/decide', { ...asking(await register()), allow: false }, { cookie });
    expect(res.json().redirectTo).toBe(`${CALLBACK}?error=access_denied&state=xyz`);
  });

  it('trades a code once, only with the right verifier, and stores no token', async () => {
    const { fields, tokens } = await connect();
    expect((await rpc(tokens.access_token, 'ping')).json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect((await form(fields)).json().error).toBe('invalid_grant');

    const client_id = await register();
    const res = await post('/api/v1/mcp/decide', { ...asking(client_id), allow: true }, { cookie });
    const code = new URL(res.json().redirectTo).searchParams.get('code')!;
    expect((await form({ ...fields, client_id, code, code_verifier: 'wrong' })).json().error).toBe('invalid_grant');
    expect((await form({ grant_type: 'password', client_id })).json().error).toBe('unsupported_grant_type');
    expect(JSON.stringify(await handle.db.select().from(mcpConnections))).not.toContain(tokens.access_token);
  });

  it('renews access, and the old tokens stop working', async () => {
    const { client_id, tokens } = await connect();
    const renew = { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token };
    expect((await form({ ...renew, client_id: await register('https://other.example/cb') })).statusCode).toBe(400);
    const next = (await form(renew)).json();
    expect((await rpc(next.access_token, 'ping')).statusCode).toBe(200);
    expect((await rpc(tokens.access_token, 'ping')).statusCode).toBe(401);
    expect((await form(renew)).statusCode).toBe(400);
  });

  it('ends at once when the user disconnects the app, is disabled, or the hour is over', async () => {
    await handle.db.delete(mcpConnections);
    const { tokens } = await connect();
    const ping = async () => (await rpc(tokens.access_token, 'ping')).statusCode;
    const status = async (s: 'active' | 'disabled') => handle.db.update(users).set({ status: s }).where(eq(users.id, userId));
    await status('disabled');
    expect(await ping()).toBe(401);
    await status('active');
    expect(await ping()).toBe(200);

    const list = (await app.inject({ url: '/api/v1/mcp/connections', headers: { cookie } })).json().connections;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Claude', lastUsedAt: expect.any(String) });
    await handle.db.update(mcpConnections).set({ accessExpiresAt: new Date(Date.now() - 1) });
    expect(await ping()).toBe(401);
    await handle.db.update(mcpConnections).set({ accessExpiresAt: new Date(Date.now() + 60_000) });
    expect(await ping()).toBe(200);
    await app.inject({ method: 'DELETE', url: `/api/v1/mcp/connections/${list[0].id}`, headers: { cookie } });
    expect(await ping()).toBe(401);
  });

  it('does not open the rest of the app with its token', async () => {
    const { tokens } = await connect();
    for (const headers of [{ authorization: `Bearer ${tokens.access_token}` }, { cookie: `cc_session=${tokens.access_token}` }]) {
      expect((await app.inject({ url: '/api/v1/settings', headers })).statusCode).toBe(401);
    }
  });
});

describe('tools', () => {
  let token: string;
  beforeAll(async () => {
    token = (await connect()).tokens.access_token;
  });

  it('introduces itself and lists its tools', async () => {
    const init = (await rpc(token, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } })).json();
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'cloud-copy' } });
    const note = await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: `Bearer ${token}` });
    expect(note.statusCode).toBe(202);
    const { tools } = (await rpc(token, 'tools/list')).json().result;
    expect(tools.map((t: { name: string }) => t.name)).toContain('start_transfer');
    for (const t of tools) expect(t.inputSchema.type, t.name).toBe('object');
    expect(tools.find((t: { name: string }) => t.name === 'start_transfer').inputSchema.required.sort()).toEqual([
      'destination_account_id', 'item_ids', 'source_account_id',
    ]);
    expect((await rpc(token, 'nope')).json().error.code).toBe(-32601);
  });

  it('shows accounts and folders, a page at a time', async () => {
    const accounts = (await use(token, 'list_accounts')).data;
    expect(accounts.map((a: { id: string }) => a.id).sort()).toEqual([mega, drive].sort());
    expect(accounts[0].file_list.checked).toMatch(/^\d\d-\d\d-\d{4} \d\d:\d\d$/);
    const top = (await use(token, 'browse_folder', { account_id: mega })).data;
    expect(top.items).toEqual([{ id: 'photos', type: 'folder', name: 'Photos', size: '4.9 KB', files: 2 }]);
    const page = (await use(token, 'browse_folder', { account_id: mega, folder_id: 'photos', limit: 1 })).data;
    expect(page).toMatchObject({ folder: 'Photos', files: 2, next_offset: 1 });
    expect(page.items).toHaveLength(1);
    expect((await use(token, 'search_folders', { account_id: drive, text: 'phot' })).data).toEqual([{ id: 'photos', name: 'Photos', path: 'Photos' }]);
  });

  it("keeps out of another user's accounts and transfers", async () => {
    for (const [name, args] of [
      ['browse_folder', { account_id: theirs }],
      ['check_duplicates', { source_account_id: theirs, destination_account_id: drive, item_ids: ['a'] }],
      ['start_transfer', { source_account_id: theirs, destination_account_id: drive, item_ids: ['a'] }],
      ['create_folder', { account_id: theirs, name: 'x' }],
    ] as const) {
      expect((await use(token, name, args)).isError, name).toBe(true);
    }
    const [row] = await handle.db.select().from(providerAccounts).where(eq(providerAccounts.id, theirs));
    const [job] = await handle.db
      .insert(jobs)
      .values({ userId: row!.userId, name: 'j', sourceAccountId: theirs, destAccountId: theirs, sourceSelection: [], destFolderId: 'root' })
      .returning();
    for (const name of ['get_transfer', 'control_transfer', 'resolve_conflicts']) {
      const r = await use(token, name, { transfer_id: job!.id, action: name === 'control_transfer' ? 'cancel' : 'skip' });
      expect(r, name).toMatchObject({ isError: true, text: 'job not found' });
    }
  });

  it('checks for duplicates, then starts a copy with the names from the cloud', async () => {
    const what = { source_account_id: mega, destination_account_id: drive, item_ids: ['photos', 'a'] };
    const found = (await use(token, 'check_duplicates', what)).data;
    expect(found.already_there[0]).toMatchObject({ name: 'Photos', in_the_destination_folder: { same: 2, different: 0, missing: 0 } });

    const defaults = { conflictPolicy: 'rename', operation: 'move' };
    await app.inject({ method: 'PUT', url: '/api/v1/settings/transfer-defaults', headers: { cookie }, payload: defaults });
    const started = await use(token, 'start_transfer', { ...what, destination_folder_id: 'photos' });
    expect(started.isError, started.text).toBe(false);
    const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, started.data.transfer_id));
    expect(job).toMatchObject({
      userId, name: 'Photos and 1 more', destFolderId: 'photos', destFolderPath: 'gdrive one/Photos',
      sourceSelection: [{ nodeId: 'photos', path: 'Photos', isFolder: true }, { nodeId: 'a', path: 'Photos/a.jpg', isFolder: false }],
      options: { conflictPolicy: 'rename', operation: 'copy' },
    });

    await handle.db.insert(jobFiles).values([
      { jobId: job!.id, sourceNodeId: 'a', sourcePath: 'Photos/a.jpg', sizeBytes: 2000, state: 'failed', error: 'gone' },
      { jobId: job!.id, sourceNodeId: 'b', sourcePath: 'Photos/b.jpg', sizeBytes: 3000, state: 'completed' },
    ]);
    const seen = (await use(token, 'get_transfer', { transfer_id: job!.id })).data;
    expect(seen.shown_files).toMatchObject([{ path: 'Photos/a.jpg', error: 'gone' }]);
    expect((await use(token, 'list_transfers', { only_running: true })).data).toHaveLength(1);
    expect((await use(token, 'control_transfer', { transfer_id: job!.id, action: 'cancel' })).data.state).toBe('cancelled');
    expect((await use(token, 'list_transfers', { only_running: true })).data).toEqual([]);
  });

  it('explains what is wrong with a call', async () => {
    expect(await use(token, 'browse_folder', { account_id: 'x' })).toMatchObject({ isError: true, text: expect.stringContaining('account_id') });
    const r = await use(token, 'start_transfer', { source_account_id: mega, destination_account_id: drive, item_ids: ['a'], destination_folder_id: 'b' });
    expect(r.isError).toBe(true);
  });
});
