import { randomUUID } from 'node:crypto';
import { Readable, type Writable } from 'node:stream';
import { Storage, type File, type MutableFile } from 'megajs';
import {
  NotSupportedError,
  ProviderError,
  type AuthState,
  type ByteRange,
  type ChunkResult,
  type CloudObject,
  type CloudProvider,
  type HealthReport,
  type ProviderCredentials,
  type ProviderCapabilities,
  type QuotaInfo,
  type RawSource,
  type UploadMeta,
  type UploadProbe,
  type UploadSession,
} from '@cloudcopy/provider-sdk';
import { guardDownload } from '../stream.js';
import { Fingerprint } from './fingerprint.js';

export const MEGA_CAPABILITIES: ProviderCapabilities = {
  version: 1,
  checksum: { algorithms: [] },
  multipart: false,
  resume: false,
  parallelUpload: false,
  serverCopy: false,
  changeFeed: false,
  softDelete: true,
  versioning: false,
  rangeDownload: true,
  minChunkSize: 262_144,
  maxChunkSize: 1_073_741_824,
  chunkSizeMultipleOf: 1,
};

/** Session-only material we persist (sealed): sid + key, never the password. */
interface MegaSession {
  key: string;
  sid: string;
  name: string;
  user: string;
}

const CRC_BYTES = 16;

/**
 * MEGA can be far away, where every request costs a round trip of 0.1 s or more, so ask
 * for larger pieces and more of them at once than megajs does (4 of at most 1 MiB).
 * At most 32 MiB per file is on its way. From Iowa to MEGA in Barcelona (0.115 s) 6 pieces
 * of 2 MiB gave about 3.5 MB/s a file.
 */
const DOWNLOAD = { maxConnections: 8, initialChunkSize: 1024 * 1024, chunkSizeIncrement: 1024 * 1024, maxChunkSize: 4 * 1024 * 1024 };

/**
 * Original modified time (epoch seconds) from a MEGA fingerprint (node attribute `c`).
 * Layout, as in the MEGA SDK: base64url( crc[16] | n | n bytes of mtime, little-endian ).
 * Returns undefined when the fingerprint is missing, damaged or holds no usable date.
 */
export function fingerprintMtime(fingerprint: unknown): number | undefined {
  if (typeof fingerprint !== 'string') return undefined;
  const buf = Buffer.from(fingerprint, 'base64url');
  const n = buf[CRC_BYTES];
  // 5 bytes reach far beyond the year 9999; longer values are negative or garbage.
  if (n === undefined || n < 1 || n > 5 || buf.length < CRC_BYTES + 1 + n) return undefined;
  return usableSeconds(buf.readUIntLE(CRC_BYTES + 1, n));
}

const MAX_SECONDS = Date.UTC(9999, 11, 31) / 1000;

function usableSeconds(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_SECONDS ? v : undefined;
}

/**
 * The file's own modified time: fingerprint first, then the numeric `t` attribute
 * older MEGA clients wrote, and only then `timestamp`, which is the upload time.
 */
export function originalModified(f: Pick<File, 'attributes' | 'timestamp'>): Date | undefined {
  const at = f.attributes as unknown as { c?: unknown; t?: unknown } | undefined | null;
  const sec = fingerprintMtime(at?.c) ?? usableSeconds(at?.t) ?? usableSeconds(f.timestamp);
  return sec === undefined ? undefined : new Date(sec * 1000);
}

function mapFile(f: File, path?: string): CloudObject {
  return {
    id: f.nodeId ?? '',
    name: f.name ?? '',
    path: path ?? f.name ?? '',
    isFolder: f.directory,
    size: f.size ?? 0,
    modified: originalModified(f),
    parentId: f.parent?.nodeId,
    raw: { nodeId: f.nodeId, label: f.label },
  };
}

const NETWORK_ERROR =
  /fetch failed|network|socket|terminated|timed? ?out|aborted|ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN/i;

export function toProviderError(err: unknown, context: string): ProviderError {
  if (err instanceof ProviderError) return err;
  const msg = (err as Error)?.message ?? String(err);
  const code = (err as { code?: unknown; cause?: { code?: unknown } })?.cause?.code ?? (err as { code?: unknown })?.code ?? '';
  if (NETWORK_ERROR.test(`${msg} ${String(code)}`)) return new ProviderError('network', `MEGA ${context}: ${msg}`, { cause: err });
  if (/ESID|EACCESS|EBLOCKED|login|auth/i.test(msg)) return new ProviderError('auth_invalid', `MEGA ${context}: ${msg}`, { cause: err });
  if (/EOVERQUOTA|bandwidth|quota/i.test(msg)) return new ProviderError('quota_exceeded', `MEGA ${context}: ${msg}`, { cause: err });
  if (/returned a 5\d\d status/i.test(msg)) return new ProviderError('server', `MEGA ${context}: ${msg}`, { cause: err });
  if (/EAGAIN|ETEMPUNAVAIL|ERATELIMIT|ETOOMANY|rate limit/i.test(msg)) return new ProviderError('rate_limited', `MEGA ${context}: ${msg}`, { cause: err });
  if (/ENOENT|not found/i.test(msg)) return new ProviderError('not_found', `MEGA ${context}: ${msg}`, { cause: err });
  return new ProviderError('unknown', `MEGA ${context}: ${msg}`, { cause: err });
}

/**
 * A MEGA file key is 32 bytes: the AES key is the first 16 XOR the last 16, and the CTR
 * nonce is bytes 16 to 24.
 */
export function megaKeyParts(fileKey: Buffer): { key: Buffer; nonce: Buffer } {
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) key[i] = fileKey[i]! ^ (fileKey.length >= 32 ? fileKey[16 + i]! : 0);
  return { key, nonce: Buffer.from(fileKey.subarray(16, 24)) };
}

/** See guardDownload: the same, with MEGA's errors translated. */
export function guardStream(open: () => Readable, stallMs?: number): Readable {
  return guardDownload(open, (err) => toProviderError(err, 'downloadStream'), stallMs);
}

/** megajs polls MEGA in the background; without a listener a lost connection there ends the process. */
function quiet(storage: Storage): Storage {
  (storage.api as unknown as NodeJS.EventEmitter).on('error', () => {});
  return storage;
}

/** An upload in progress. MEGA cannot continue one after a restart, so it lives in memory only. */
interface MegaUpload {
  stream: Writable;
  /** Read by megajs when the upload ends, so the fingerprint can be filled in on the way. */
  attributes: { c?: string };
  fingerprint: Fingerprint;
  modified?: Date;
  size: number;
  written: number;
  finished: Promise<CloudObject>;
  file?: CloudObject;
  failed?: ProviderError;
  touchedAt: number;
}

const UPLOAD_IDLE_MS = 24 * 60 * 60 * 1000;
/** Shared by all connections: the registry opens a new one every half hour. */
const uploads = new Map<string, MegaUpload>();

export class MegaProvider implements CloudProvider {
  readonly id = 'mega';
  readonly capabilities = MEGA_CAPABILITIES;
  private storage: Storage | null = null;

  constructor(storage?: Storage) {
    this.storage = storage ?? null;
  }

  /** Rehydrate a provider from a previously sealed session (no password needed). */
  static async fromSession(sessionJson: string): Promise<MegaProvider> {
    const s = JSON.parse(sessionJson) as MegaSession;
    const storage = quiet(Storage.fromJSON({ ...s, options: { keepalive: false } as never }));
    // fromJSON restores the session (sid + key) but does NOT fetch the file tree,
    // so storage.root/children are empty. Load the account tree explicitly.
    await storage.ready.catch(() => undefined);
    try {
      await storage.reload(true);
    } catch (err) {
      throw toProviderError(err, 'session reload');
    }
    if (!storage.root) {
      throw new ProviderError('auth_invalid', 'MEGA session could not load the account — reconnect the account');
    }
    return new MegaProvider(storage);
  }

  private ensure(): Storage {
    if (!this.storage) throw new ProviderError('auth_invalid', 'MEGA not authenticated');
    return this.storage;
  }

  async authenticate(creds: ProviderCredentials): Promise<AuthState> {
    if (creds.kind !== 'password') throw new NotSupportedError('mega.authenticate(non-password)');
    try {
      const storage = quiet(new Storage({ email: creds.email, password: creds.password, autoload: true, autologin: true }));
      await storage.ready;
      this.storage = storage;
      const full = storage.toJSON();
      // Persist session material only — strip the password from options.
      const session: MegaSession = { key: full.key, sid: full.sid, name: full.name, user: full.user };
      return {
        session: JSON.stringify(session),
        meta: { email: creds.email, name: full.name ?? '', user: full.user ?? '' },
      };
    } catch (err) {
      throw toProviderError(err, 'authenticate');
    }
  }

  async refresh(state: AuthState): Promise<AuthState> {
    // MEGA sessions are long-lived; rehydrate to validate.
    this.storage = (await MegaProvider.fromSession(state.session)).storage;
    return state;
  }

  /** 'root' is the Cloud Drive. */
  private node(id: string): MutableFile | undefined {
    const storage = this.ensure();
    return id === 'root' ? storage.root : storage.files[id];
  }

  private folder(parentId: string | null): MutableFile {
    const node = this.node(parentId ?? 'root');
    if (!node) throw new ProviderError('not_found', `MEGA folder ${parentId} not found`);
    return node;
  }

  async listFolders(parentId: string | null): Promise<CloudObject[]> {
    try {
      const children = this.folder(parentId).children ?? [];
      return children.filter((c) => c.directory).map((c) => mapFile(c));
    } catch (err) {
      throw toProviderError(err, 'listFolders');
    }
  }

  async listFiles(parentId: string | null): Promise<CloudObject[]> {
    try {
      const children = this.folder(parentId).children ?? [];
      return children.filter((c) => !c.directory).map((c) => mapFile(c));
    } catch (err) {
      throw toProviderError(err, 'listFiles');
    }
  }

  async getMetadata(id: string): Promise<CloudObject> {
    const node = this.node(id);
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    return mapFile(node);
  }

  /** The whole tree is in memory already. The trash is a tree of its own, so it is not included. */
  async *listAll(): AsyncGenerator<CloudObject[]> {
    const root = this.folder(null);
    let page: CloudObject[] = [];
    const todo: File[] = [...(root.children ?? [])];
    for (let f = todo.pop(); f; f = todo.pop()) {
      page.push({ ...mapFile(f), name: f.name || `unnamed-${f.nodeId}` });
      if (f.directory) todo.push(...(f.children ?? []));
      if (page.length < 2000) continue;
      yield page;
      page = [];
    }
    yield page;
  }

  withSubfolders(ids: string[]): Promise<Set<string>> {
    return Promise.resolve(new Set(ids.filter((id) => this.node(id)?.children?.some((c) => c.directory))));
  }

  folderSize(id: string): number {
    let bytes = 0;
    const todo: File[] = [this.folder(id)];
    for (let f = todo.pop(); f; f = todo.pop()) {
      if (f.directory) todo.push(...(f.children ?? []));
      else bytes += f.size ?? 0;
    }
    return bytes;
  }

  async searchFolders(query: string): Promise<CloudObject[]> {
    const q = query.toLowerCase();
    const storage = this.ensure();
    return Object.values(storage.files)
      .filter((f) => f.directory && (f.name ?? '').toLowerCase().includes(q))
      .slice(0, 50)
      .map((f) => mapFile(f));
  }

  async downloadStream(id: string, range?: ByteRange): Promise<Readable> {
    const node = this.ensure().files[id];
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    if (range && range.end <= range.start) return Readable.from([]);
    // megajs `end` is the inclusive last byte; our ByteRange.end is exclusive.
    const opts = { ...DOWNLOAD, ...(range ? { start: range.start, end: range.end - 1 } : {}) };
    return guardStream(() => node.download(opts));
  }

  /**
   * The download address and key of a file, so a worker thread can fetch ranges and
   * decrypt them natively. The address is fresh for each call.
   */
  async rawDownload(id: string): Promise<RawSource> {
    const storage = this.ensure();
    const node = storage.files[id];
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    const key = node.key;
    if (!key || key.length < 24) throw new ProviderError('unknown', `MEGA node ${id} has no file key`);
    let res: { g?: unknown; s?: unknown };
    try {
      const api = storage.api as unknown as { request(json: Record<string, unknown>): Promise<{ g?: unknown; s?: unknown }> };
      res = await api.request({ a: 'g', g: 1, ssl: 0, n: id });
    } catch (err) {
      throw toProviderError(err, 'rawDownload');
    }
    if (typeof res.g !== 'string' || !res.g.startsWith('http')) {
      throw new ProviderError('rate_limited', 'MEGA gave no download address, maybe a rate limit');
    }
    return { url: res.g, ...megaKeyParts(key), size: Number(res.s ?? node.size ?? 0) };
  }

  // ── destination ops ──
  createUpload(meta: UploadMeta): Promise<UploadSession> {
    for (const [id, u] of uploads) {
      if (Date.now() - u.touchedAt < UPLOAD_IDLE_MS) continue;
      u.stream.destroy();
      uploads.delete(id);
    }
    const parent = this.folder(meta.parentId);
    const attributes: MegaUpload['attributes'] = {};
    const stream = parent.upload({
      name: meta.name,
      size: meta.size,
      attributes,
      maxConnections: 8,
      // Half a minute of retries per piece; after that the engine decides.
      handleRetries: (tries: number, error: Error | null, cb: (e: Error | null) => void) =>
        tries > 5 ? cb(error) : void setTimeout(() => cb(null), 1000 * 2 ** (tries - 1)),
    } as Parameters<MutableFile['upload']>[0]);
    const upload: MegaUpload = {
      stream,
      attributes,
      fingerprint: new Fingerprint(meta.size),
      modified: meta.modified,
      size: meta.size,
      written: 0,
      touchedAt: Date.now(),
      finished: new Promise<CloudObject>((resolve, reject) => {
        stream.on('error', (err: unknown) => {
          upload.failed ??= toProviderError(err, 'upload');
          reject(upload.failed);
        });
        stream.on('complete', (file: MutableFile) => {
          upload.file = mapFile(file);
          resolve(upload.file);
        });
      }),
    };
    upload.finished.catch(() => {}); // reported by the next call
    if (meta.size === 0) this.date(upload);
    const sessionUri = `mega-upload:${randomUUID()}`;
    uploads.set(sessionUri, upload);
    return Promise.resolve({ sessionUri });
  }

  private date(u: MegaUpload): void {
    if (u.modified) u.attributes.c = u.fingerprint.serialize(u.modified);
  }

  async uploadChunk(session: UploadSession, buf: Buffer, offset: number): Promise<ChunkResult> {
    const u = uploads.get(session.sessionUri);
    if (!u) throw new ProviderError('session_expired', 'MEGA upload is no longer open');
    if (u.failed) throw u.failed;
    if (offset !== u.written) return { done: false, committedOffset: u.written };
    u.touchedAt = Date.now();
    u.fingerprint.add(buf, offset);
    u.written += buf.length;
    const last = u.written >= u.size;
    if (last) this.date(u);
    // A copy, because megajs encrypts the given buffer in place.
    // Waits while MEGA is busy with earlier data, so memory use stays small.
    await Promise.race([new Promise<void>((resolve) => u.stream.write(Buffer.from(buf), () => resolve())), u.finished]);
    if (!last) return { done: false, committedOffset: u.written };
    u.stream.end();
    return { done: true, file: await u.finished };
  }

  async probeUpload(session: UploadSession): Promise<UploadProbe> {
    const u = uploads.get(session.sessionUri);
    if (!u) return { status: 'expired', committedOffset: 0 };
    if (u.failed) {
      uploads.delete(session.sessionUri);
      if (['network', 'server', 'rate_limited'].includes(u.failed.code)) return { status: 'expired', committedOffset: 0 };
      // Such as a full account: starting over would not help, so say what is wrong.
      throw new ProviderError('unknown', u.failed.message, { cause: u.failed });
    }
    if (u.written >= u.size) return { status: 'completed', committedOffset: u.size, file: await u.finished };
    return { status: 'open', committedOffset: u.written };
  }

  completeUpload(session: UploadSession): Promise<CloudObject> {
    const u = uploads.get(session.sessionUri);
    if (!u) throw new ProviderError('session_expired', 'MEGA upload is no longer open');
    return u.finished;
  }

  abortUpload(session: UploadSession): Promise<void> {
    uploads.get(session.sessionUri)?.stream.destroy();
    uploads.delete(session.sessionUri);
    return Promise.resolve();
  }

  verify(id: string): Promise<CloudObject> {
    return this.getMetadata(id);
  }

  async quota(): Promise<QuotaInfo> {
    try {
      const info = await this.ensure().getAccountInfo();
      return { totalBytes: info.spaceTotal, usedBytes: info.spaceUsed };
    } catch (err) {
      throw toProviderError(err, 'quota');
    }
  }

  copy(): Promise<CloudObject> {
    throw new NotSupportedError('mega.copy');
  }
  async move(id: string, newParentId: string): Promise<void> {
    const node = this.ensure().files[id];
    const target = this.node(newParentId);
    if (!node || !target) throw new ProviderError('not_found', 'MEGA move: node or target missing');
    try {
      await (node as { moveTo(t: File): Promise<void> }).moveTo(target);
    } catch (err) {
      throw toProviderError(err, 'move');
    }
    this.relocate(node, target);
  }

  /** megajs does not update its own tree, and would go on listing the node in its old place. */
  private relocate(node: MutableFile, target: MutableFile | undefined): void {
    const siblings = node.parent?.children;
    const at = siblings?.indexOf(node) ?? -1;
    if (at >= 0) siblings!.splice(at, 1);
    node.parent = target;
    if (target && !target.children?.includes(node)) (target.children ??= []).push(node);
  }

  inTrash(id: string): Promise<boolean | null> {
    const storage = this.ensure();
    const node = storage.files[id];
    if (!node) return Promise.resolve(null);
    let top: File = node;
    while (top.parent) top = top.parent;
    return Promise.resolve(top === storage.trash);
  }

  restore(id: string, parentId: string): Promise<void> {
    return this.move(id, parentId);
  }

  async purge(id: string): Promise<void> {
    if (!(await this.inTrash(id))) throw new ProviderError('unknown', 'MEGA purge: not in the trash');
    const storage = this.ensure();
    const node = storage.files[id]!;
    try {
      await (node as { delete(permanent: boolean): Promise<void> }).delete(true);
    } catch (err) {
      throw toProviderError(err, 'purge');
    }
    this.relocate(node, undefined);
    delete storage.files[id];
  }

  async rename(id: string, name: string): Promise<void> {
    const node = this.ensure().files[id];
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    await (node as { rename(n: string): Promise<void> }).rename(name);
  }
  async delete(id: string): Promise<void> {
    const node = this.ensure().files[id];
    if (!node) return;
    try {
      await (node as { delete(permanent?: boolean): Promise<void> }).delete(false);
    } catch (err) {
      throw toProviderError(err, 'delete');
    }
    this.relocate(node, this.ensure().trash);
  }
  async createFolder(parentId: string | null, name: string): Promise<CloudObject> {
    const parent = this.folder(parentId);
    try {
      return mapFile(await parent.mkdir({ name }));
    } catch (err) {
      throw toProviderError(err, 'createFolder');
    }
  }

  async health(): Promise<HealthReport> {
    const start = Date.now();
    try {
      await this.ensure().getAccountInfo();
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, error: (err as Error).message };
    }
  }
}
