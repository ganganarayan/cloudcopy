export interface Account {
  id: string;
  providerId: string;
  label: string;
  status: string;
  email: string;
  quotaTotal: number | null;
  quotaUsed: number | null;
}

export interface Entry {
  id: string;
  name: string;
  /** Unknown for Google Drive folders until the account has been scanned. */
  size?: number;
  /** In a folder, once the account has been scanned. */
  files?: number;
  isFolder: boolean;
  hasSubfolders?: boolean;
  /** Why it cannot be copied as a file. */
  unavailable?: string;
}

export const PROVIDER_NAMES: Record<string, string> = { mega: 'MEGA', gdrive: 'Google Drive' };

export interface Job {
  id: string;
  name: string;
  /** The server that carries it. */
  server: string;
  sourceAccountId: string;
  destAccountId: string;
  destFolderPath: string | null;
  state: string;
  mode: string;
  totalFiles: number;
  totalBytes: number;
  transferredBytes: number;
  completedFiles: number;
  failedFiles: number;
  skippedFiles: number;
  /** Files that already exist and wait for the user's choice. */
  conflicts: number;
  /** The destination reached its daily upload limit: its files wait until this time (ISO). */
  limitUntil?: string | null;
  /** Google has stopped taking uploads into the destination (its daily cap). */
  cap?: CapInfo | null;
  /** Average bytes per second of each direction while it was busy. Null for older transfers. */
  downloadBps: number | null;
  uploadBps: number | null;
  /** Right now: bytes per second and files on their way. */
  speedBps: number;
  activeFiles: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** Split by size ("auto"): what each route carries of it. */
  routes?: RouteCard[];
  /** Split by size: false when the pair is not MEGA to Google Drive, so Google and Oracle share it. */
  cloudflareTakesPart?: boolean;
}

export interface RouteCard {
  route: 'google' | 'oracle' | 'cloudflare';
  label: string;
  state: 'Running' | 'Daily limit' | 'Stopped today' | 'Paused' | 'Waiting' | 'Done' | 'Listing files';
  speedBps: number;
  downloadBps: number | null;
  uploadBps: number | null;
  activeFiles: number;
  completedFiles: number;
  failedFiles: number;
  transferredBytes: number;
  /** Cloudflare only: at its own limit, when it goes on again (ISO). */
  stoppedUntil: string | null;
  /** This month's bill from the route's provider; only for the super admin. */
  billing: RouteBill | null;
}

/** What one route's provider bills this month so far. amount is null when it cannot be told, with note saying why. */
export interface RouteBill {
  amount: number | null;
  currency: string | null;
  /** YYYY-MM-DD */
  periodStart: string;
  asOf: string | null;
  note: string | null;
}

export interface BillingSettings {
  google: { table: string; project: string; keyEmail: string | null; keyMask: string | null; wakeKeyEmail: string | null };
  oracle: { tenancy: string; user: string; fingerprint: string; region: string; keyMask: string } | null;
  cloudflare: { accountId: string; tokenMask: string } | null;
}

export interface CapInfo {
  since: string;
  liftsAround: string;
  nextTry: string | null;
  bytes: number;
  transfers: { name: string; bytes: number }[];
}

/** One stretch of a transfer on one route, from a start or resume to the next stop. */
export interface RunSegment {
  startedAt: string;
  endedAt: string;
  seconds: number;
  files: number;
  bytes: number;
  bps: number;
  startReason: 'Started' | 'Resumed' | 'After the daily limit' | 'Went on';
  endReason: 'Running' | 'Paused' | 'Daily limit' | 'Cancelled' | 'Finished' | 'Stopped';
}

export interface RouteRuns {
  route: string;
  label: string;
  files: number;
  bytes: number;
  seconds: number;
  bps: number;
  runs: RunSegment[];
}

export type ConflictPolicy = 'skip' | 'skip_if_same_size' | 'replace_older' | 'overwrite' | 'rename' | 'ask';
export type ConflictAction = 'skip' | 'replace' | 'rename';
export type Operation = 'copy' | 'move';

export interface TransferOptions {
  conflictPolicy: ConflictPolicy;
  operation: Operation;
  includeExtensions: string[];
  excludeExtensions: string[];
  minSizeBytes?: number;
  maxSizeBytes?: number;
  skipEmpty: boolean;
  nameIncludes: string[];
  nameExcludes: string[];
  recurse: boolean;
}

export const defaultTransferOptions: TransferOptions = {
  conflictPolicy: 'skip',
  operation: 'copy',
  includeExtensions: [],
  excludeExtensions: [],
  skipEmpty: false,
  nameIncludes: [],
  nameExcludes: [],
  recurse: true,
};

export interface JobFile {
  id: string;
  path: string;
  state: string;
  paused: boolean;
  conflict: boolean;
  size: number;
  committedOffset: number;
  attempt: number;
  verified: boolean | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: 'super_admin' | 'user';
}

export interface PendingUser {
  id: string;
  email: string;
  displayName: string | null;
}

export interface Settings {
  transferDefaults: TransferOptions;
  /** Only for the super admin. The secret itself never leaves the server. */
  google: { clientId: string; secretMask: string | null; redirectUri: string } | null;
  limits: { maxFiles: number; dailyCapGb: number; maxFilesAllowed: number } | null;
  /** Only for the super admin. The key itself never leaves the server. */
  wake: { google: WakeSettings | null } | null;
  /** Only for the super admin. The secret itself never leaves the server. */
  cloudflare: CloudflareSettings | null;
  /** Only for the super admin. Where each route's bill is read; keys and tokens never leave the server. */
  billing: BillingSettings | null;
  /** Where "Google, Oracle and Cloudflare, by file size" divides a transfer. */
  bands: SplitBands;
  /** Only for the super admin. The Hostinger route's traffic of this month. */
  traffic: Traffic | null;
  /** Only for the super admin. The password itself never leaves the server. */
  mail: MailSettings | null;
  canSetMail: boolean;
  /** Only for the super admin: every saved key, never its value. */
  keys: SavedKey[];
}
/** A key saved in Settings. */
export interface SavedKey {
  id: string;
  label: string;
  mask: string;
  off: boolean;
}
export type KeyStep = 'reveal' | 'enable' | 'disable' | 'delete';
export interface MailSettings {
  host: string;
  port: number;
  user: string;
  from: string;
  passMask: string | null;
}
/** In and out both count. At the limit the route's transfers go to Google Cloud until the next month. */
export interface Traffic {
  month: string;
  usedGb: number;
  limitGb: number;
  reached: boolean;
}
/** Up to smallMb: Cloudflare. Over bigMb: Google. Oracle in between. */
export interface SplitBands {
  smallMb: number;
  bigMb: number;
}
export interface CloudflareSettings {
  url: string;
  secretMask: string;
  plan: 'free' | 'paid';
}
export interface WakeSettings {
  project: string;
  zone: string;
  instance: string;
  email: string;
  keyMask: string;
}
/** AI apps that may use Cloud Copy for this user. */
export interface McpStatus {
  /** What the user enters in the AI app. */
  url: string;
  connections: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[];
}
export type GoogleCheck = 'ok' | 'rejected' | 'redirect' | 'unknown';

/** The list of files of an account, kept in the app's database. */
export interface IndexStatus {
  accountId: string;
  /** Null until the first scan is complete. */
  finishedAt: string | null;
  error: string | null;
  files: number | null;
  bytes: number | null;
  progress: { phase: 'waiting' | 'listing' | 'finishing'; files: number; folders: number; bytes: number; expectedBytes: number | null } | null;
}

export interface TrashItem {
  id: string;
  accountId: string;
  name: string;
  path: string;
  isFolder: boolean;
  size: number;
  files: number;
  deletedAt: string;
  purgeAt: string;
}

export interface Comparison {
  same: number;
  different: number;
  missing: number;
}
export interface DuplicateReport {
  id: string;
  name: string;
  isFolder: boolean;
  files: number;
  /** The same name in the folder it would go into. */
  there: Comparison | null;
  elsewhere: ({ path: string; files: number; size: number } & Comparison)[];
}

export interface Outcome {
  done: number;
  failed: { name: string; message: string }[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    /** Names that already exist where something would go. */
    readonly duplicates?: string[],
  ) {
    super(message);
  }
}

export const SERVER_NAMES: Record<string, string> = {
  hostinger: 'Hostinger',
  google: 'Google Cloud',
  oracle: 'Oracle Cloud',
  cloudflare: 'Cloudflare',
  auto: 'Google, Oracle and Cloudflare, by file size',
};

export interface ServerList {
  /** Where this user's new transfers run. */
  selected: string;
  servers: { kind: string; label: string; online: boolean; wakes: boolean; lastSeenAt: string | null; commit: string | null }[];
  bands: SplitBands;
  trafficReached: boolean;
  /** Cloudflare is at its own limit for today: when it goes on again (ISO), else null. */
  cloudflareStoppedUntil: string | null;
}

/** Fired when the server no longer recognises this browser's session. */
export const SIGNED_OUT_EVENT = 'cloudcopy:signed-out';

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    const body = (await res.json().catch(() => ({}))) as { message?: string; duplicates?: string[] };
    throw new ApiError(body.message ?? `${res.status} ${res.statusText}`, body.duplicates);
  }
  return res.json() as Promise<T>;
}

const base = '/api/v1';

const postJson = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const putJson = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

export const api = {
  settings: () => fetch(`${base}/settings`).then((r) => json<Settings>(r)),
  saveGoogle: (clientId: string, clientSecret?: string) =>
    putJson('/settings/google', { clientId, clientSecret }).then((r) =>
      json<{ google: NonNullable<Settings['google']>; check: GoogleCheck }>(r),
    ),
  saveCloudflare: (input: { url: string; secret?: string; plan: 'free' | 'paid' }) =>
    putJson('/settings/cloudflare', input).then((r) => json<{ cloudflare: CloudflareSettings; status: string }>(r)),
  saveWake: (input: { project: string; zone: string; instance: string; key?: string }) =>
    putJson('/settings/wake/google', input).then((r) => json<{ wake: WakeSettings; status: string }>(r)),
  saveBillingGoogle: (input: { table: string; project: string; key?: string; useWakeKey?: boolean }) =>
    putJson('/settings/billing/google', input).then((r) => json<{ billing: BillingSettings; bill: RouteBill }>(r)),
  saveBillingOracle: (input: { tenancy: string; user: string; fingerprint: string; region: string; key?: string }) =>
    putJson('/settings/billing/oracle', input).then((r) => json<{ billing: BillingSettings; bill: RouteBill }>(r)),
  saveBillingCloudflare: (input: { accountId: string; token?: string }) =>
    putJson('/settings/billing/cloudflare', input).then((r) => json<{ billing: BillingSettings; bill: RouteBill }>(r)),
  saveMail: (input: { host: string; port: number; user: string; from: string; pass?: string; testTo: string }) =>
    putJson('/settings/mail', input).then((r) => json<{ mail: MailSettings }>(r)),
  /** Only reveal answers with the key itself. */
  keyAction: (id: string, step: KeyStep) =>
    fetch(`${base}/settings/keys/${id}/${step}`, { method: 'POST' }).then((r) => json<{ value?: string }>(r)),
  saveTraffic: (limitGb: number) => putJson('/settings/traffic', { limitGb }).then((r) => json<{ traffic: Traffic }>(r)),
  saveBands: (bands: SplitBands) => putJson('/settings/bands', bands).then((r) => json<{ bands: SplitBands }>(r)),
  saveLimits: (maxFiles: number, dailyCapGb: number) =>
    putJson('/settings/limits', { maxFiles, dailyCapGb })
      .then((r) => json<{ limits: NonNullable<Settings['limits']> }>(r))
      .then((d) => d.limits),
  saveTransferDefaults: (options: TransferOptions) =>
    putJson('/settings/transfer-defaults', options)
      .then((r) => json<{ transferDefaults: TransferOptions }>(r))
      .then((d) => d.transferDefaults),
  mcpStatus: () => fetch(`${base}/mcp/connections`).then((r) => json<McpStatus>(r)),
  mcpDisconnect: (id: string) => fetch(`${base}/mcp/connections/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  /** Which app asks for access. `asking` is what it put in the address of the page. */
  mcpAsking: (asking: Record<string, string>) => postJson('/mcp/asking', asking).then((r) => json<{ name: string; host: string }>(r)),
  /** Returns the address to go back to. */
  mcpDecide: (asking: Record<string, string>, allow: boolean) =>
    postJson('/mcp/decide', { ...asking, allow })
      .then((r) => json<{ redirectTo: string }>(r))
      .then((d) => d.redirectTo),
  resolveConflicts: (jobId: string, action: ConflictAction, fileId?: string) =>
    postJson(`/jobs/${jobId}/conflicts`, { action, fileId }).then((r) => json<{ resolved: number }>(r)),
  authState: () => fetch(`${base}/auth/state`).then((r) => json<{ user: User | null; needsSetup: boolean }>(r)),
  login: (input: { email: string; password: string }) =>
    postJson('/auth/login', input).then((r) => json<{ user: User }>(r)).then((d) => d.user),
  setup: (input: { code: string; displayName: string; email: string; password: string }) =>
    postJson('/auth/setup', input).then((r) => json<{ user: User }>(r)).then((d) => d.user),
  signUp: (input: { displayName: string; email: string; password: string }) =>
    postJson('/auth/signup', input).then((r) => json<{ ok: boolean }>(r)),
  forgotPassword: (email: string) => postJson('/auth/forgot', { email }).then((r) => json<{ ok: boolean; byEmail?: boolean }>(r)),
  resetPassword: (input: { email: string; code: string; password: string }) =>
    postJson('/auth/reset', input).then((r) => json<{ user: User }>(r)).then((d) => d.user),
  changePassword: (password: string) => putJson('/auth/password', { password }).then((r) => json(r)),
  pendingUsers: () => fetch(`${base}/users/pending`).then((r) => json<{ users: PendingUser[] }>(r)).then((d) => d.users),
  decideUser: (id: string, action: 'approve' | 'decline') =>
    fetch(`${base}/users/${id}/${action}`, { method: 'POST' }).then((r) => json(r)),
  logout: () => fetch(`${base}/auth/logout`, { method: 'POST' }).then((r) => json(r)),
  listServers: () => fetch(`${base}/servers`).then((r) => json<ServerList>(r)),
  selectServer: (kind: string) => putJson('/servers/selected', { kind }).then((r) => json<ServerList>(r)),
  listAccounts: () => fetch(`${base}/accounts`).then((r) => json<{ accounts: Account[] }>(r)).then((d) => d.accounts),
  addMega: (email: string, password: string, label = '') =>
    fetch(`${base}/accounts/mega`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, label }),
    }).then((r) => json<{ account: Account }>(r)),
  driveConnectUrl: () => fetch(`${base}/accounts/gdrive/connect`).then((r) => json<{ url: string }>(r)).then((d) => d.url),
  deleteAccount: (id: string) => fetch(`${base}/accounts/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  /** open: the user is looking at the app, so old lists are brought up to date. */
  indexStatus: (open = false) =>
    fetch(`${base}/index${open ? '?open=1' : ''}`)
      .then((r) => json<{ accounts: IndexStatus[] }>(r))
      .then((d) => d.accounts),
  /** Scan again, in the background. */
  sync: (accountId: string) => postJson(`/accounts/${accountId}/sync`, {}).then((r) => json(r)),
  createFolder: (accountId: string, parentId: string, name: string, allowDuplicates: boolean) =>
    postJson(`/accounts/${accountId}/folders`, { parentId, name, allowDuplicates }).then((r) => json<object>(r)),
  rename: (accountId: string, nodeId: string, name: string, allowDuplicates: boolean) =>
    postJson(`/accounts/${accountId}/rename`, { nodeId, name, allowDuplicates }).then((r) => json<object>(r)),
  moveItems: (accountId: string, ids: string[], toId: string, allowDuplicates: boolean) =>
    postJson(`/accounts/${accountId}/move`, { ids, toId, allowDuplicates }).then((r) => json<Outcome>(r)),
  deleteItems: (accountId: string, ids: string[]) => postJson(`/accounts/${accountId}/trash`, { ids }).then((r) => json<Outcome>(r)),
  trash: () => fetch(`${base}/trash`).then((r) => json<{ items: TrashItem[] }>(r)).then((d) => d.items),
  restore: (id: string) => postJson(`/trash/${id}/restore`, {}).then((r) => json<{ path: string }>(r)),
  /** Null when an account has not been scanned yet. */
  checkDuplicates: (input: { sourceAccountId: string; destAccountId: string; ids: string[]; destFolderId: string }) =>
    postJson('/jobs/check', input)
      .then((r) => json<{ duplicates: DuplicateReport[] | null }>(r))
      .then((d) => d.duplicates),
  browse: (accountId: string, parentId?: string) => {
    const q = new URLSearchParams(parentId ? { parentId } : {});
    return fetch(`${base}/accounts/${accountId}/browse?${q}`).then((r) => json<{ folders: Entry[]; files: Entry[] }>(r));
  },
  searchFolders: (accountId: string, q: string) =>
    fetch(`${base}/accounts/${accountId}/search?q=${encodeURIComponent(q)}`)
      .then((r) => json<{ folders: Entry[] }>(r))
      .then((d) => d.folders),
  /** The folders from the top of the account down to this one. */
  folderPath: (accountId: string, folderId: string) =>
    fetch(`${base}/accounts/${accountId}/path?folderId=${encodeURIComponent(folderId)}`)
      .then((r) => json<{ path: { id: string; name: string }[] }>(r))
      .then((d) => d.path),
  /** Newest first, 100 at a time. */
  listJobs: (offset = 0) =>
    fetch(`${base}/jobs?offset=${offset}`).then((r) => json<{ jobs: Job[] }>(r)).then((d) => d.jobs),
  createJob: (input: {
    name: string;
    sourceAccountId: string;
    destAccountId: string;
    sourceSelection: { nodeId: string; path: string; isFolder: boolean }[];
    destFolderId: string;
    destFolderPath?: string;
    options?: TransferOptions;
  }) =>
    fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }).then((r) => json<{ id: string }>(r)),
  jobAction: (id: string, action: 'pause' | 'resume' | 'cancel' | 'retry') =>
    fetch(`${base}/jobs/${id}/${action}`, { method: 'POST' }).then((r) => json(r)),
  jobFiles: (id: string) =>
    fetch(`${base}/jobs/${id}/files`).then((r) => json<{ files: JobFile[] }>(r)).then((d) => d.files),
  jobRuns: (id: string) =>
    fetch(`${base}/jobs/${id}/runs`).then((r) => json<{ routes: RouteRuns[] }>(r)).then((d) => d.routes),
  fileAction: (jobId: string, fileId: string, action: 'pause' | 'resume' | 'cancel') =>
    fetch(`${base}/jobs/${jobId}/files/${fileId}/${action}`, { method: 'POST' }).then((r) => json(r)),
};

/** DD-MM-YYYY HH:MM in Indian time, whatever the browser's own locale is. */
export function formatIST(iso: string): string {
  const t = new Date(new Date(iso).getTime() + 330 * 60_000).toISOString();
  return `${t.slice(8, 10)}-${t.slice(5, 7)}-${t.slice(0, 4)} ${t.slice(11, 16)}`;
}

/** DD-MM-YYYY of a YYYY-MM-DD day. */
export function formatDay(day: string): string {
  return `${day.slice(8, 10)}-${day.slice(5, 7)}-${day.slice(0, 4)}`;
}

/** An amount of money, always in Indian digit grouping, with the provider's currency. */
export function formatMoney(amount: number, currency: string | null): string {
  if (!currency) return inIndia(amount, 2);
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: currency ?? 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency ?? ''}`.trim();
  }
}

export function formatBytes(n: number): string {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const inIndia = (n: number, digits: number) => n.toLocaleString('en-IN', { maximumFractionDigits: digits });

export const formatCount = (n: number) => inIndia(n, 0);

/** The same amount in KB, MB, GB and TB. */
export function allUnits(bytes: number): string {
  return [`${inIndia(bytes / 1024, 0)} KB`, `${inIndia(bytes / 1024 ** 2, 1)} MB`, `${inIndia(bytes / 1024 ** 3, 2)} GB`, `${inIndia(bytes / 1024 ** 4, 4)} TB`].join(' · ');
}

/** The speed in the unit that fits, and the same speed in the other one. */
export function formatSpeed(bps: number): [main: string, other: string] {
  const kb = `${inIndia(bps / 1024, 0)} KBps`;
  const mb = `${inIndia(bps / 1024 ** 2, 2)} MBps`;
  return bps >= 1024 ** 2 ? [mb, kb] : [kb, mb];
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  const [d, h, m] = [Math.floor(s / 86400), Math.floor((s % 86400) / 3600), Math.floor((s % 3600) / 60)];
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min ${s % 60} s`;
  return `${s} s`;
}

/** Connect to the live progress WebSocket. */
export function connectWs(onEvent: (ev: Record<string, unknown>) => void): WebSocket {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}${base}/ws`);
  ws.onmessage = (e) => {
    try {
      onEvent(JSON.parse(e.data));
    } catch {
      /* ignore */
    }
  };
  return ws;
}
