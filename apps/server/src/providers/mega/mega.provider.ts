import { Readable } from 'node:stream';
import { Storage, type File } from 'megajs';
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
  type UploadMeta,
  type UploadProbe,
  type UploadSession,
} from '@cloudcopy/provider-sdk';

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

/** Longest silence from MEGA before the download is given up and resumed later. */
const STALL_MS = 120_000;

/**
 * Pass a MEGA download on with its errors translated, so the engine can tell a lost
 * connection from a real failure, and give up on a connection that has gone silent.
 */
export function guardStream(open: () => Readable, stallMs = STALL_MS): Readable {
  async function* read(): AsyncGenerator<Buffer> {
    let stream: Readable | undefined;
    let failed: unknown;
    try {
      stream = open();
      // On an HTTP error megajs emits 'error' and then still writes the error page into the
      // stream as if it were file data, so nothing may be passed on once an error was seen.
      // The listener also keeps a late error from ending the process.
      stream.on('error', (err) => {
        failed ??= err ?? new Error('unknown download error');
      });
      const it = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const next = it.next();
        next.catch(() => {});
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('network', 'MEGA download: no data received, connection stalled')), stallMs);
        });
        const r = await Promise.race([next, stalled]).finally(() => clearTimeout(timer));
        if (failed) throw failed;
        if (r.done) return;
        yield r.value;
      }
    } catch (err) {
      throw toProviderError(err, 'downloadStream');
    } finally {
      stream?.destroy();
    }
  }
  return Readable.from(read(), { objectMode: true, highWaterMark: 1 });
}

/** megajs polls MEGA in the background; without a listener a lost connection there ends the process. */
function quiet(storage: Storage): Storage {
  (storage.api as unknown as NodeJS.EventEmitter).on('error', () => {});
  return storage;
}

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

  private folder(parentId: string | null): File {
    const storage = this.ensure();
    if (!parentId) return storage.root;
    const node = storage.files[parentId];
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
    const node = this.ensure().files[id];
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    return mapFile(node);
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
    // megajs `end` is the inclusive last byte; our ByteRange.end is exclusive.
    const opts = range ? { start: range.start, end: range.end - 1 } : {};
    return guardStream(() => node.download(opts));
  }

  // ── destination ops: MEGA is source-only in the current flow ──
  createUpload(_meta: UploadMeta): Promise<UploadSession> {
    throw new NotSupportedError('mega.createUpload');
  }
  uploadChunk(): Promise<ChunkResult> {
    throw new NotSupportedError('mega.uploadChunk');
  }
  probeUpload(): Promise<UploadProbe> {
    throw new NotSupportedError('mega.probeUpload');
  }
  completeUpload(): Promise<CloudObject> {
    throw new NotSupportedError('mega.completeUpload');
  }
  abortUpload(): Promise<void> {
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
    const target = this.ensure().files[newParentId];
    if (!node || !target) throw new ProviderError('not_found', 'MEGA move: node or target missing');
    await (node as { moveTo(t: File): Promise<void> }).moveTo(target);
  }
  async rename(id: string, name: string): Promise<void> {
    const node = this.ensure().files[id];
    if (!node) throw new ProviderError('not_found', `MEGA node ${id} not found`);
    await (node as { rename(n: string): Promise<void> }).rename(name);
  }
  async delete(id: string): Promise<void> {
    const node = this.ensure().files[id];
    if (!node) return;
    await (node as { delete(permanent?: boolean): Promise<void> }).delete(false);
  }
  async createFolder(parentId: string | null, name: string): Promise<CloudObject> {
    const parent = this.folder(parentId) as unknown as { mkdir(o: { name: string }): Promise<File> };
    const created = await parent.mkdir({ name });
    return mapFile(created);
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
