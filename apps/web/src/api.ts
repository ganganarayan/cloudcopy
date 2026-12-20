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
  /** Unknown for Google Drive folders. */
  size?: number;
  isFolder: boolean;
  hasSubfolders?: boolean;
  /** Why it cannot be copied as a file. */
  unavailable?: string;
}

export const PROVIDER_NAMES: Record<string, string> = { mega: 'MEGA', gdrive: 'Google Drive' };

export interface Job {
  id: string;
  name: string;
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
}
export type GoogleCheck = 'ok' | 'rejected' | 'redirect' | 'unknown';

export interface ServerList {
  /** The cloud this copy of the app runs on, when it is one of the known ones. */
  current: string | null;
  servers: { kind: string; label: string; url: string | null }[];
}

/** Fired when the server no longer recognises this browser's session. */
export const SIGNED_OUT_EVENT = 'cloudcopy:signed-out';

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `${res.status} ${res.statusText}`);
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
  saveLimits: (maxFiles: number, dailyCapGb: number) =>
    putJson('/settings/limits', { maxFiles, dailyCapGb })
      .then((r) => json<{ limits: NonNullable<Settings['limits']> }>(r))
      .then((d) => d.limits),
  saveTransferDefaults: (options: TransferOptions) =>
    putJson('/settings/transfer-defaults', options)
      .then((r) => json<{ transferDefaults: TransferOptions }>(r))
      .then((d) => d.transferDefaults),
  resolveConflicts: (jobId: string, action: ConflictAction, fileId?: string) =>
    postJson(`/jobs/${jobId}/conflicts`, { action, fileId }).then((r) => json<{ resolved: number }>(r)),
  authState: () => fetch(`${base}/auth/state`).then((r) => json<{ user: User | null; needsSetup: boolean }>(r)),
  login: (input: { email: string; password: string }) =>
    postJson('/auth/login', input).then((r) => json<{ user: User }>(r)).then((d) => d.user),
  setup: (input: { code: string; displayName: string; email: string; password: string }) =>
    postJson('/auth/setup', input).then((r) => json<{ user: User }>(r)).then((d) => d.user),
  signUp: (input: { displayName: string; email: string; password: string }) =>
    postJson('/auth/signup', input).then((r) => json<{ ok: boolean }>(r)),
  pendingUsers: () => fetch(`${base}/users/pending`).then((r) => json<{ users: PendingUser[] }>(r)).then((d) => d.users),
  decideUser: (id: string, action: 'approve' | 'decline') =>
    fetch(`${base}/users/${id}/${action}`, { method: 'POST' }).then((r) => json(r)),
  logout: () => fetch(`${base}/auth/logout`, { method: 'POST' }).then((r) => json(r)),
  listServers: () => fetch(`${base}/servers`).then((r) => json<ServerList>(r)),
  saveServer: (kind: string, url: string) =>
    putJson(`/servers/${kind}`, { url }).then((r) => json<ServerList>(r)),
  listAccounts: () => fetch(`${base}/accounts`).then((r) => json<{ accounts: Account[] }>(r)).then((d) => d.accounts),
  addMega: (email: string, password: string, label = '') =>
    fetch(`${base}/accounts/mega`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, label }),
    }).then((r) => json<{ account: Account }>(r)),
  driveConnectUrl: () => fetch(`${base}/accounts/gdrive/connect`).then((r) => json<{ url: string }>(r)).then((d) => d.url),
  deleteAccount: (id: string) => fetch(`${base}/accounts/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  browse: (accountId: string, parentId?: string, fresh = false) => {
    const q = new URLSearchParams({ ...(parentId ? { parentId } : {}), ...(fresh ? { fresh: '1' } : {}) });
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
  fileAction: (jobId: string, fileId: string, action: 'pause' | 'resume' | 'cancel') =>
    fetch(`${base}/jobs/${jobId}/files/${fileId}/${action}`, { method: 'POST' }).then((r) => json(r)),
};

/** DD-MM-YYYY HH:MM in Indian time, whatever the browser's own locale is. */
export function formatIST(iso: string): string {
  const t = new Date(new Date(iso).getTime() + 330 * 60_000).toISOString();
  return `${t.slice(8, 10)}-${t.slice(5, 7)}-${t.slice(0, 4)} ${t.slice(11, 16)}`;
}

export function formatBytes(n: number): string {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const inIndia = (n: number, digits: number) => n.toLocaleString('en-IN', { maximumFractionDigits: digits });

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
