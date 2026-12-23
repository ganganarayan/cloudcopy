import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  NotSupportedError,
  ProviderError,
  type AuthState,
  type ByteRange,
  type ChunkResult,
  type CloudObject,
  type CloudProvider,
  type HealthReport,
  type ProviderCapabilities,
  type QuotaInfo,
  type UploadMeta,
  type UploadProbe,
  type UploadSession,
} from '@cloudcopy/provider-sdk';
import type { AccountRow, IProviderRegistry } from '../src/providers/registry.js';

/** Deterministic pseudo-random bytes so source reads are reproducible. */
export function genBytes(size: number, seed = 7): Buffer {
  const b = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) b[i] = (i * 131 + seed) & 0xff;
  return b;
}

const NOOP_CAPS: ProviderCapabilities = {
  version: 1,
  checksum: { algorithms: ['md5'] },
  multipart: false,
  resume: true,
  parallelUpload: false,
  serverCopy: false,
  changeFeed: false,
  softDelete: false,
  versioning: false,
  rangeDownload: true,
  minChunkSize: 1,
  maxChunkSize: 1 << 30,
  chunkSizeMultipleOf: 1,
};

export class FakeSourceProvider implements CloudProvider {
  readonly id = 'mega';
  readonly capabilities = NOOP_CAPS;
  readonly deleted: string[] = [];
  /** File ids that cannot be downloaded, like a Google Doc. */
  readonly unavailable = new Set<string>();
  private files = new Map<string, { size: number; seed: number; name: string; modified?: Date }>();

  private folders = new Map<string, { name: string; parent: string; modified?: Date }>();
  private parentOf = new Map<string, string>();

  addFolder(id: string, name: string, parent = '', modified?: Date): void {
    this.folders.set(id, { name, parent, modified });
  }
  /** Put a file in a folder. Files never placed are listed under any id (flat tests). */
  place(id: string, folder: string): void {
    this.parentOf.set(id, folder);
  }
  addFile(id: string, size: number, seed = 7, modified?: Date, name = `${id}.bin`): void {
    this.files.set(id, { size, seed, name, modified });
  }
  bytes(id: string): Buffer {
    const f = this.files.get(id)!;
    return genBytes(f.size, f.seed);
  }

  authenticate(): Promise<AuthState> {
    return Promise.resolve({ session: '{}', meta: {} });
  }
  refresh(s: AuthState): Promise<AuthState> {
    return Promise.resolve(s);
  }
  listFolders(parent?: string | null): Promise<CloudObject[]> {
    return Promise.resolve(
      [...this.folders].filter(([, f]) => f.parent === parent).map(([id, f]) => ({ id, name: f.name, path: f.name, isFolder: true, size: 0, modified: f.modified })),
    );
  }
  listFiles(parent?: string | null): Promise<CloudObject[]> {
    return Promise.resolve(
      [...this.files].filter(([id]) => (this.parentOf.get(id) ?? parent) === parent).map(([id, f]) => ({ id, name: f.name, path: f.name, isFolder: false, size: f.size, modified: f.modified, unavailable: this.unavailable.has(id) ? 'not a file' : undefined })),
    );
  }
  getMetadata(id: string): Promise<CloudObject> {
    const d = this.folders.get(id);
    if (d) return Promise.resolve({ id, name: d.name, path: d.name, isFolder: true, size: 0, modified: d.modified });
    const f = this.files.get(id);
    if (!f) return Promise.reject(new ProviderError('not_found', id));
    return Promise.resolve({ id, name: f.name, path: f.name, isFolder: false, size: f.size, modified: f.modified });
  }
  downloadStream(id: string, range?: ByteRange): Promise<Readable> {
    const full = this.bytes(id);
    const start = range?.start ?? 0;
    const end = range?.end ?? full.length;
    const slice = full.subarray(start, end);
    // Emit in small pieces to exercise chunk reassembly + backpressure.
    async function* gen() {
      for (let i = 0; i < slice.length; i += 64 * 1024) yield slice.subarray(i, i + 64 * 1024);
    }
    return Promise.resolve(Readable.from(gen()));
  }
  createUpload(): Promise<UploadSession> {
    throw new NotSupportedError('fakeSource.createUpload');
  }
  uploadChunk(): Promise<ChunkResult> {
    throw new NotSupportedError('fakeSource.uploadChunk');
  }
  probeUpload(): Promise<UploadProbe> {
    throw new NotSupportedError('fakeSource.probeUpload');
  }
  completeUpload(): Promise<CloudObject> {
    throw new NotSupportedError('fakeSource.completeUpload');
  }
  abortUpload(): Promise<void> {
    return Promise.resolve();
  }
  verify(id: string): Promise<CloudObject> {
    return this.getMetadata(id);
  }
  quota(): Promise<QuotaInfo> {
    return Promise.resolve({ totalBytes: null, usedBytes: null });
  }
  copy(): Promise<CloudObject> {
    throw new NotSupportedError('copy');
  }
  move(): Promise<void> {
    return Promise.resolve();
  }
  rename(): Promise<void> {
    return Promise.resolve();
  }
  delete(id: string): Promise<void> {
    this.deleted.push(id);
    this.files.delete(id);
    return Promise.resolve();
  }
  createFolder(): Promise<CloudObject> {
    throw new NotSupportedError('createFolder');
  }
  health(): Promise<HealthReport> {
    return Promise.resolve({ ok: true, latencyMs: 0 });
  }
}

interface FakeUpload {
  id: string;
  parentId: string;
  name: string;
  size: number;
  received: Buffer;
  done: boolean;
  modified: Date;
}

/**
 * Destination with real resumable semantics: strictly sequential offsets,
 * 308-style partial acks, completion md5. Optional one-shot failure at an offset.
 */
export class FakeDestProvider implements CloudProvider {
  readonly id = 'gdrive';
  readonly capabilities = NOOP_CAPS;
  uploads = new Map<string, FakeUpload>();
  readonly dateFixes: string[] = [];
  private seq = 0;
  offline = 0; // this many calls fail as if the connection was down
  lostReplies = 0; // the chunk IS stored, but the reply is lost
  partialChunks = 0; // only half of the chunk is stored
  corrupt = 0; // the finished file has another checksum than what was sent
  calls: string[] = [];
  private online(call: string): void {
    this.calls.push(call);
    if (this.offline > 0) {
      this.offline--;
      throw new ProviderError('network', 'connection down', { retryAfterMs: 1 });
    }
  }
  failAtOffset: number | null = null; // throws once when a chunk lands at this offset

  authenticate(): Promise<AuthState> {
    return Promise.resolve({ session: '{}', meta: {} });
  }
  refresh(s: AuthState): Promise<AuthState> {
    return Promise.resolve(s);
  }
  folders = new Map<string, { name: string; parentId: string; modified?: Date }>();
  failFolderDates = false;
  private touch(folderId: string): void {
    const f = this.folders.get(folderId);
    if (f) f.modified = new Date(); // worst case: every addition changes the folder's date
  }
  folderDate(name: string): string | undefined {
    return [...this.folders.values()].find((f) => f.name === name)?.modified?.toISOString();
  }
  readonly trashed: string[] = [];
  rootGone = false;
  private folderSeq = 0;
  failCreateFolder = 0; // the folder IS created, but the reply is lost, this many times

  /** Every finished file as "folder/sub/name", sorted. */
  tree(root: string): string[] {
    const pathOf = (id: string): string => {
      if (id === root) return '';
      const f = this.folders.get(id)!;
      return `${pathOf(f.parentId)}${f.name}/`;
    };
    return [...this.uploads.values()].filter((u) => u.done).map((u) => `${pathOf(u.parentId)}${u.name}`).sort();
  }
  /** A file that was there before the job. */
  addExisting(id: string, parentId: string, name: string, size: number): void {
    this.uploads.set(id, { id, parentId, name, size, received: Buffer.alloc(size), done: true, modified: new Date(0) });
  }
  async listFolders(parent?: string | null): Promise<CloudObject[]> {
    await new Promise((r) => setTimeout(r, 5));
    return [...this.folders].filter(([, f]) => f.parentId === parent).map(([id, f]) => ({ id, name: f.name, path: f.name, isFolder: true, size: 0 }));
  }
  listFiles(parent?: string | null): Promise<CloudObject[]> {
    return Promise.resolve([...this.uploads.values()].filter((u) => u.done && u.parentId === parent).map((u) => this.toObject(u)));
  }
  getMetadata(id: string): Promise<CloudObject> {
    const u = [...this.uploads.values()].find((x) => x.id === id);
    if (!u) return Promise.reject(new ProviderError('not_found', id));
    return Promise.resolve(this.toObject(u));
  }
  downloadStream(): Promise<Readable> {
    throw new NotSupportedError('fakeDest.downloadStream');
  }
  async createUpload(meta: UploadMeta): Promise<UploadSession> {
    this.online('createUpload');
    if (this.rootGone || (meta.parentId.startsWith('folder-') && !this.folders.has(meta.parentId))) {
      return Promise.reject(new ProviderError('session_expired', 'parent gone')); // what the Drive adapter gives for a 404
    }
    const uri = `mem://${++this.seq}`;
    this.uploads.set(uri, { id: `drive-${this.seq}`, parentId: meta.parentId, name: meta.name, size: meta.size, received: Buffer.alloc(0), done: false,
      // Like Drive: no date given means the moment of the copy.
      modified: meta.modified ?? new Date() });
    return Promise.resolve({ sessionUri: uri });
  }
  async uploadChunk(session: UploadSession, buf: Buffer, offset: number, totalSize: number): Promise<ChunkResult> {
    this.online('uploadChunk');
    const u = this.uploads.get(session.sessionUri);
    if (!u) return Promise.reject(new ProviderError('session_expired', 'no session'));
    if (offset !== u.received.length) {
      return Promise.reject(new ProviderError('server', `non-sequential: got ${offset}, expected ${u.received.length}`));
    }
    if (this.failAtOffset !== null && offset === this.failAtOffset) {
      this.failAtOffset = null; // fail once, then succeed on retry
      return Promise.reject(new ProviderError('rate_limited', 'injected 429', { retryAfterMs: 1 }));
    }
    if (this.partialChunks > 0) {
      this.partialChunks--;
      u.received = Buffer.concat([u.received, buf.subarray(0, buf.length >> 1)]);
      return { done: false, committedOffset: u.received.length };
    }
    u.received = Buffer.concat([u.received, buf]);
    if (u.received.length >= totalSize) {
      u.done = true;
      this.touch(u.parentId);
      if (this.corrupt > 0) {
        this.corrupt--;
        u.received = Buffer.from(u.received);
        u.received[0]! ^= 0xff;
      }
    }
    if (this.lostReplies > 0) {
      this.lostReplies--;
      throw new ProviderError('network', 'reply lost', { retryAfterMs: 1 });
    }
    if (u.done) {
      return Promise.resolve({ done: true, file: this.toObject(u) });
    }
    return Promise.resolve({ done: false, committedOffset: u.received.length });
  }
  /** Sessions Google refuses to report on (403 "User rate limit exceeded"), while new ones work. */
  refusedSessions = new Set<string>();
  async probeUpload(session: UploadSession, _total: number): Promise<UploadProbe> {
    this.online('probeUpload');
    if (this.refusedSessions.has(session.sessionUri)) {
      throw new ProviderError('rate_limited', 'Drive probeUpload failed: 403 {"reason": "userRateLimitExceeded"}', { retryAfterMs: 1 });
    }
    const u = this.uploads.get(session.sessionUri);
    if (!u) return Promise.resolve({ status: 'expired', committedOffset: 0 });
    if (u.done) return Promise.resolve({ status: 'completed', committedOffset: u.size, file: this.toObject(u) });
    return Promise.resolve({ status: 'open', committedOffset: u.received.length });
  }
  completeUpload(session: UploadSession): Promise<CloudObject> {
    const u = this.uploads.get(session.sessionUri)!;
    return Promise.resolve(this.toObject(u));
  }
  abortUpload(): Promise<void> {
    return Promise.resolve();
  }
  verify(id: string): Promise<CloudObject> {
    return this.getMetadata(id);
  }
  quota(): Promise<QuotaInfo> {
    return Promise.resolve({ totalBytes: 1 << 30, usedBytes: 0 });
  }
  copy(): Promise<CloudObject> {
    throw new NotSupportedError('copy');
  }
  move(): Promise<void> {
    return Promise.resolve();
  }
  rename(): Promise<void> {
    return Promise.resolve();
  }
  setModified(id: string, modified: Date): Promise<void> {
    const folder = this.folders.get(id);
    if (folder) {
      if (this.failFolderDates) return Promise.reject(new ProviderError('unknown', 'no'));
      folder.modified = modified;
      return Promise.resolve();
    }
    const u = [...this.uploads.values()].find((x) => x.id === id);
    if (!u) return Promise.reject(new ProviderError('not_found', id));
    this.dateFixes.push(id);
    u.modified = modified;
    return Promise.resolve();
  }
  delete(id: string): Promise<void> {
    this.trashed.push(id);
    for (const [k, u] of this.uploads) if (u.id === id) this.uploads.delete(k);
    return Promise.resolve();
  }
  async createFolder(parentId: string | null, name: string): Promise<CloudObject> {
    await new Promise((r) => setTimeout(r, 5));
    const id = `folder-${++this.folderSeq}`;
    this.folders.set(id, { name, parentId: parentId!, modified: new Date() });
    this.touch(parentId!);
    if (this.failCreateFolder-- > 0) throw new ProviderError('server', 'reply lost', { retryAfterMs: 1 });
    return { id, name, path: name, isFolder: true, size: 0 };
  }
  health(): Promise<HealthReport> {
    return Promise.resolve({ ok: true, latencyMs: 0 });
  }

  private toObject(u: FakeUpload): CloudObject {
    return {
      id: u.id,
      name: u.name,
      path: u.name,
      isFolder: false,
      size: u.received.length,
      modified: u.modified,
      checksum: { algorithm: 'md5', value: createHash('md5').update(u.received).digest('hex') },
    };
  }
}

export class FakeRegistry implements IProviderRegistry {
  constructor(private readonly byAccount: Map<string, CloudProvider>) {}
  connect(account: AccountRow): Promise<CloudProvider> {
    const p = this.byAccount.get(account.id);
    if (!p) return Promise.reject(new Error(`no fake provider for account ${account.id}`));
    return Promise.resolve(p);
  }
  invalidate(): void {
    /* no-op */
  }
}
