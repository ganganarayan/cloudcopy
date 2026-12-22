import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { OAuth2Client } from 'google-auth-library';
import {
  NotSupportedError,
  ProviderError,
  type AuthState,
  type ByteRange,
  type ChangePage,
  type ChunkResult,
  type CloudObject,
  type CloudProvider,
  type HealthReport,
  type ProviderCredentials,
  type ProviderCapabilities,
  type QuotaInfo,
  type RawReply,
  type UploadMeta,
  type UploadProbe,
  type UploadSession,
} from '@cloudcopy/provider-sdk';
import { guardDownload } from '../stream.js';
import { withRetry } from '../../engine/retry.js';
import { driveError, driveErrorFrom, driveFetch, parseCommittedOffset } from './http.js';
import { createOAuthClient, exchangeCode, type GoogleOAuthConfig } from './oauth.js';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,parents';

export const GDRIVE_CAPABILITIES: ProviderCapabilities = {
  version: 1,
  checksum: { algorithms: ['md5'] },
  multipart: false,
  resume: true,
  parallelUpload: false,
  serverCopy: true,
  changeFeed: true,
  softDelete: true,
  versioning: true,
  rangeDownload: true,
  minChunkSize: 262_144,
  maxChunkSize: 1_073_741_824,
  chunkSizeMultipleOf: 262_144,
};

/** Session material we persist (sealed). Never includes the client secret. */
interface DriveSession {
  refreshToken: string;
  sub: string;
  email: string;
}

function mapFile(f: Record<string, unknown>): CloudObject {
  const isFolder = f.mimeType === FOLDER_MIME;
  const size = f.size ? Number(f.size) : 0;
  return {
    id: String(f.id),
    name: String(f.name ?? ''),
    path: String(f.name ?? ''),
    isFolder,
    size,
    checksum: f.md5Checksum ? { algorithm: 'md5', value: String(f.md5Checksum) } : undefined,
    modified: f.modifiedTime ? new Date(String(f.modifiedTime)) : undefined,
    created: f.createdTime ? new Date(String(f.createdTime)) : undefined,
    mime: f.mimeType ? String(f.mimeType) : undefined,
    parentId: (f.parents as string[] | undefined)?.[0],
    // Docs, Sheets, shortcuts and the like exist only inside Google: there is no file to download.
    unavailable:
      !isFolder && String(f.mimeType ?? '').startsWith('application/vnd.google-apps.')
        ? 'Google Docs, Sheets, Slides and shortcuts cannot be copied as files'
        : undefined,
    raw: f,
  };
}

export class GDriveProvider implements CloudProvider {
  readonly id = 'gdrive';
  readonly capabilities = GDRIVE_CAPABILITIES;
  private client: OAuth2Client;

  constructor(
    private readonly cfg: GoogleOAuthConfig,
    private session?: DriveSession,
  ) {
    this.client = createOAuthClient(cfg);
    if (session) this.client.setCredentials({ refresh_token: session.refreshToken });
  }

  async authenticate(creds: ProviderCredentials): Promise<AuthState> {
    if (creds.kind !== 'oauth_code') throw new NotSupportedError('gdrive.authenticate(non-oauth)');
    const identity = await exchangeCode(this.cfg, creds.code);
    this.session = { refreshToken: identity.refreshToken, sub: identity.sub, email: identity.email };
    this.client.setCredentials({ refresh_token: identity.refreshToken });
    return {
      session: JSON.stringify(this.session),
      meta: { email: identity.email, sub: identity.sub, name: identity.name ?? '' },
      expiresAt: identity.expiryDate,
    };
  }

  async refresh(state: AuthState): Promise<AuthState> {
    // OAuth2Client refreshes access tokens on demand; the refresh token is the durable secret.
    return state;
  }

  private async token(): Promise<string> {
    try {
      const { token } = await this.client.getAccessToken();
      if (!token) throw new ProviderError('auth_invalid', 'Drive: no access token from refresh');
      return token;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      // No answer from Google means no connection, not a bad sign-in.
      const status = (err as { response?: { status?: number } }).response?.status;
      const code = status === undefined ? 'network' : status >= 500 ? 'server' : 'auth_expired';
      throw new ProviderError(code, `Drive token refresh failed: ${(err as Error).message}`, {
        cause: err,
      });
    }
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.token();
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    const res = await driveFetch(path.startsWith('http') ? path : `${DRIVE}${path}`, { ...init, headers });
    return res;
  }

  private async listChildren(parentId: string | null, kind: 'folders' | 'files'): Promise<CloudObject[]> {
    const parent = parentId ?? 'root';
    const q = `'${parent}' in parents and trashed = false and mimeType ${kind === 'folders' ? '=' : '!='} '${FOLDER_MIME}'`;
    const out: CloudObject[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q,
        fields: `nextPageToken,files(${FIELDS})`,
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await this.api(`/files?${params}`);
      if (!res.ok) throw await driveError(res, 'list');
      const data = (await res.json()) as { files?: Record<string, unknown>[]; nextPageToken?: string };
      for (const f of data.files ?? []) out.push(mapFile(f));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  listFolders(parentId: string | null): Promise<CloudObject[]> {
    return this.listChildren(parentId, 'folders');
  }

  listFiles(parentId: string | null): Promise<CloudObject[]> {
    return this.listChildren(parentId, 'files');
  }

  async getMetadata(id: string): Promise<CloudObject> {
    const res = await this.api(`/files/${id}?fields=${FIELDS}&supportsAllDrives=true`);
    if (!res.ok) throw await driveError(res, 'getMetadata');
    return mapFile((await res.json()) as Record<string, unknown>);
  }

  async *listAll(): AsyncGenerator<CloudObject[]> {
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: 'trashed = false',
        fields: `nextPageToken,files(${FIELDS})`,
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const data = await withRetry(async () => {
        const res = await this.api(`/files?${params}`);
        if (!res.ok) throw await driveError(res, 'list all');
        return (await res.json()) as { files?: Record<string, unknown>[]; nextPageToken?: string };
      });
      yield (data.files ?? []).map(mapFile);
      pageToken = data.nextPageToken;
    } while (pageToken);
  }

  async startCursor(): Promise<string> {
    const res = await this.api('/changes/startPageToken?supportsAllDrives=true');
    if (!res.ok) throw await driveError(res, 'changes');
    return String(((await res.json()) as { startPageToken: string }).startPageToken);
  }

  async changes(cursor: string): Promise<ChangePage> {
    const params = new URLSearchParams({
      pageToken: cursor,
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS},trashed))`,
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const res = await this.api(`/changes?${params}`);
    if (!res.ok) throw await driveError(res, 'changes');
    const data = (await res.json()) as {
      nextPageToken?: string;
      newStartPageToken?: string;
      changes?: { fileId?: string; removed?: boolean; file?: Record<string, unknown> & { trashed?: boolean } }[];
    };
    const changed: CloudObject[] = [];
    const removed: string[] = [];
    for (const c of data.changes ?? []) {
      if (!c.fileId) continue; // a change to a shared drive itself
      if (c.removed || !c.file || c.file.trashed) removed.push(c.fileId);
      else changed.push(mapFile(c.file));
    }
    return { changed, removed, cursor: data.nextPageToken ?? data.newStartPageToken ?? cursor, more: !!data.nextPageToken };
  }

  async withSubfolders(ids: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    const groups: string[][] = [];
    for (let i = 0; i < ids.length; i += 40) groups.push(ids.slice(i, i + 40));
    await Promise.all(
      groups.map(async (group) => {
        const q = `mimeType = '${FOLDER_MIME}' and trashed = false and (${group.map((id) => `'${id}' in parents`).join(' or ')})`;
        let pageToken: string | undefined;
        do {
          const params = new URLSearchParams({
            q,
            fields: 'nextPageToken,files(parents)',
            pageSize: '1000',
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
          });
          if (pageToken) params.set('pageToken', pageToken);
          const res = await this.api(`/files?${params}`);
          if (!res.ok) throw await driveError(res, 'subfolders');
          const data = (await res.json()) as { files?: { parents?: string[] }[]; nextPageToken?: string };
          for (const f of data.files ?? []) for (const p of f.parents ?? []) found.add(p);
          pageToken = data.nextPageToken;
        } while (pageToken && group.some((id) => !found.has(id)));
      }),
    );
    return found;
  }

  /** Search folders across the whole account (My Drive AND Computers) by name. */
  async searchFolders(query: string): Promise<CloudObject[]> {
    const safe = query.replace(/['\\]/g, '\\$&');
    const q = `mimeType = '${FOLDER_MIME}' and trashed = false and name contains '${safe}'`;
    const params = new URLSearchParams({
      q,
      fields: `files(${FIELDS})`,
      pageSize: '50',
      corpora: 'user',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const res = await this.api(`/files?${params}`);
    if (!res.ok) throw await driveError(res, 'search');
    const data = (await res.json()) as { files?: Record<string, unknown>[] };
    return (data.files ?? []).map(mapFile);
  }

  async downloadStream(id: string, range?: ByteRange): Promise<Readable> {
    if (range && range.end <= range.start) return Readable.from([]);
    // identity: a compressed answer would not match the size and offsets.
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    if (range) headers.range = `bytes=${range.start}-${range.end - 1}`;
    const res = await this.api(`/files/${id}?alt=media&supportsAllDrives=true`, { headers });
    if (!res.ok) {
      const err = await driveError(res, 'download');
      // 'session_expired' is about uploads: here a 404 means the file itself is gone.
      throw err.code === 'session_expired' ? new ProviderError('not_found', err.message, { cause: err }) : err;
    }
    if (!res.body || (range && range.start > 0 && res.status !== 206)) {
      throw new ProviderError('server', 'Drive download: the requested part was not returned');
    }
    const body = res.body as unknown as ReadableStream;
    return guardDownload(
      () => Readable.fromWeb(body),
      (err) =>
        err instanceof ProviderError
          ? err
          : new ProviderError('network', `Drive download interrupted: ${(err as Error)?.message ?? String(err)}`, { cause: err }),
    );
  }

  async createUpload(meta: UploadMeta): Promise<UploadSession> {
    const token = await this.token();
    const res = await driveFetch(`${UPLOAD}/files?uploadType=resumable&supportsAllDrives=true`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-length': String(meta.size),
        'x-upload-content-type': meta.mime ?? 'application/octet-stream',
      },
      body: JSON.stringify({
        name: meta.name,
        parents: [meta.parentId],
        // Without this Drive stamps the file with the moment of the copy.
        ...(meta.modified ? { modifiedTime: meta.modified.toISOString() } : {}),
      }),
    });
    if (!res.ok) throw await driveError(res, 'createUpload');
    const location = res.headers.get('location');
    if (!location) throw new ProviderError('server', 'Drive createUpload: no session Location header');
    return { sessionUri: location };
  }

  async uploadWhole(meta: UploadMeta, body: Buffer): Promise<CloudObject> {
    const token = await this.token();
    const boundary = `cloudcopy-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const head = Buffer.from(
      `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n` +
        JSON.stringify({
          name: meta.name,
          parents: [meta.parentId],
          ...(meta.modified ? { modifiedTime: meta.modified.toISOString() } : {}),
        }) +
        `\r\n--${boundary}\r\ncontent-type: ${meta.mime ?? 'application/octet-stream'}\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--`);
    const res = await driveFetch(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=${FIELDS}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` },
      body: Buffer.concat([head, body, tail]),
    });
    if (!res.ok) throw await driveError(res, 'upload');
    return mapFile((await res.json()) as Record<string, unknown>);
  }

  async findByName(parentId: string, name: string): Promise<CloudObject[]> {
    const safe = (v: string) => v.replace(/['\\]/g, '\\$&');
    const params = new URLSearchParams({
      q: `'${safe(parentId)}' in parents and name = '${safe(name)}' and mimeType != '${FOLDER_MIME}' and trashed = false`,
      fields: `files(${FIELDS})`,
      pageSize: '100',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const res = await this.api(`/files?${params}`);
    if (!res.ok) throw await driveError(res, 'findByName');
    const data = (await res.json()) as { files?: Record<string, unknown>[] };
    return (data.files ?? []).map(mapFile);
  }

  async uploadChunk(
    session: UploadSession,
    buf: Buffer,
    offset: number,
    totalSize: number,
  ): Promise<ChunkResult> {
    const end = offset + buf.length - 1;
    const res = await driveFetch(session.sessionUri, {
      method: 'PUT',
      headers: {
        'content-length': String(buf.length),
        'content-range': `bytes ${offset}-${end}/${totalSize}`,
      },
      body: buf,
    });
    if (res.status === 308) {
      // No Range header means Drive holds nothing yet; it may also hold only part of this chunk.
      return { done: false, committedOffset: parseCommittedOffset(res.headers.get('range')) };
    }
    if (res.status === 200 || res.status === 201) {
      // The upload is done: losing the connection now must not send the chunk again.
      const done = (await res.json()) as { id: string };
      const file = await this.getMetadata(String(done.id)).catch(() => mapFile(done));
      return { done: true, file };
    }
    throw await driveError(res, 'uploadChunk');
  }

  rawUploadUrl(session: UploadSession): string {
    // The resumable session address carries its own authorisation: no token needed.
    return session.sessionUri;
  }

  async rawUploadResult(reply: RawReply): Promise<ChunkResult> {
    if (reply.status === 308) return { done: false, committedOffset: parseCommittedOffset(reply.range) };
    if (reply.status === 200 || reply.status === 201) {
      const done = JSON.parse(reply.body) as { id: string };
      const file = await this.getMetadata(String(done.id)).catch(() => mapFile(done));
      return { done: true, file };
    }
    throw driveErrorFrom(reply.status, reply.body, reply.retryAfter, 'uploadChunk');
  }

  async probeUpload(session: UploadSession, totalSize: number): Promise<UploadProbe> {
    const res = await driveFetch(session.sessionUri, {
      method: 'PUT',
      headers: { 'content-range': `bytes */${totalSize}` },
    });
    if (res.status === 308) {
      return { status: 'open', committedOffset: parseCommittedOffset(res.headers.get('range')) };
    }
    if (res.status === 200 || res.status === 201) {
      const file = mapFile((await res.json()) as Record<string, unknown>);
      return { status: 'completed', committedOffset: file.size, file };
    }
    if (res.status === 404 || res.status === 410) return { status: 'expired', committedOffset: 0 };
    throw await driveError(res, 'probeUpload');
  }

  async completeUpload(session: UploadSession): Promise<CloudObject> {
    // With Drive, completion is signalled by the final uploadChunk (200/201). If we only
    // have the session, probe returns the completed file.
    const probe = await this.probeUpload(session, 0).catch(() => null);
    if (probe?.file) return probe.file;
    throw new ProviderError('server', 'Drive completeUpload: session not finalized');
  }

  async abortUpload(session: UploadSession): Promise<void> {
    await driveFetch(session.sessionUri, { method: 'DELETE' }).catch(() => {});
  }

  verify(id: string): Promise<CloudObject> {
    return this.getMetadata(id);
  }

  async quota(): Promise<QuotaInfo> {
    const res = await this.api('/about?fields=storageQuota');
    if (!res.ok) throw await driveError(res, 'quota');
    const data = (await res.json()) as { storageQuota?: { limit?: string; usage?: string } };
    return {
      totalBytes: data.storageQuota?.limit ? Number(data.storageQuota.limit) : null,
      usedBytes: data.storageQuota?.usage ? Number(data.storageQuota.usage) : null,
    };
  }

  async copy(id: string, newParentId: string): Promise<CloudObject> {
    const res = await this.api(`/files/${id}/copy?fields=${FIELDS}&supportsAllDrives=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parents: [newParentId] }),
    });
    if (!res.ok) throw await driveError(res, 'copy');
    return mapFile((await res.json()) as Record<string, unknown>);
  }

  async move(id: string, newParentId: string): Promise<void> {
    const cur = await this.getMetadata(id);
    const prev = (cur.raw?.parents as string[] | undefined)?.join(',') ?? '';
    const params = new URLSearchParams({ addParents: newParentId, removeParents: prev, supportsAllDrives: 'true' });
    const res = await this.api(`/files/${id}?${params}`, { method: 'PATCH' });
    if (!res.ok) throw await driveError(res, 'move');
  }

  async rename(id: string, name: string): Promise<void> {
    const res = await this.api(`/files/${id}?supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw await driveError(res, 'rename');
  }

  async setModified(id: string, modified: Date): Promise<void> {
    const res = await this.api(`/files/${id}?fields=id&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modifiedTime: modified.toISOString() }),
    });
    if (!res.ok) throw await driveError(res, 'setModified');
  }

  /** Moves to the trash (kept 30 days by Google), never a permanent delete. */
  async delete(id: string): Promise<void> {
    const res = await this.api(`/files/${id}?fields=id&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    if (!res.ok && res.status !== 404) throw await driveError(res, 'delete');
  }

  async inTrash(id: string): Promise<boolean | null> {
    const res = await this.api(`/files/${id}?fields=trashed&supportsAllDrives=true`);
    if (res.status === 404) return null;
    if (!res.ok) throw await driveError(res, 'trash state');
    return Boolean(((await res.json()) as { trashed?: boolean }).trashed);
  }

  async restore(id: string, parentId: string): Promise<void> {
    const res = await this.api(`/files/${id}?fields=id,parents&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: false }),
    });
    if (!res.ok) throw await driveError(res, 'restore');
    const { parents } = (await res.json()) as { parents?: string[] };
    if (!parents?.includes(parentId)) await this.move(id, parentId);
  }

  async purge(id: string): Promise<void> {
    const res = await this.api(`/files/${id}?supportsAllDrives=true`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw await driveError(res, 'purge');
  }

  async createFolder(parentId: string | null, name: string): Promise<CloudObject> {
    const res = await this.api(`/files?fields=${FIELDS}&supportsAllDrives=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId ?? 'root'] }),
    });
    if (!res.ok) throw await driveError(res, 'createFolder');
    return mapFile((await res.json()) as Record<string, unknown>);
  }

  async health(): Promise<HealthReport> {
    const start = Date.now();
    try {
      await this.token();
      const res = await this.api('/about?fields=user');
      return { ok: res.ok, latencyMs: Date.now() - start, error: res.ok ? undefined : `status ${res.status}` };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: (err as Error).message };
    }
  }
}
