import type { Readable } from 'node:stream';
import type { CloudObject } from './CloudObject.js';
import type { ProviderCapabilities } from './Capabilities.js';
import type { AuthState, ProviderCredentials } from './Auth.js';

export interface ByteRange {
  /** Inclusive start offset. */
  start: number;
  /** Exclusive end offset. */
  end: number;
}

export interface UploadMeta {
  name: string;
  parentId: string;
  size: number;
  mime?: string;
  /** Original last-modified time of the source file, to be kept at the destination. */
  modified?: Date;
}

export interface UploadSession {
  /** Opaque provider session handle (Drive: resumable session URI). Persisted in upload_sessions. */
  sessionUri: string;
  /** Epoch ms when the session expires, if the provider documents it. */
  expiresAt?: number;
}

export type ChunkResult =
  | { done: false; committedOffset: number }
  | { done: true; file: CloudObject };

/** Raw bytes of a source file: a plain URL taking `/start-end` ranges, AES-128-CTR encrypted. */
export interface RawSource {
  url: string;
  /** 16-byte AES key. */
  key: Buffer;
  /** 8-byte CTR nonce; the counter is the byte offset / 16. */
  nonce: Buffer;
  size: number;
}

/** What came back from a raw chunk PUT. */
export interface RawReply {
  status: number;
  /** The Range header, lower-cased name. */
  range: string | null;
  retryAfter: string | null;
  body: string;
}

export interface UploadProbe {
  status: 'open' | 'completed' | 'expired';
  /** Bytes durably committed by the provider (valid when status==='open'). */
  committedOffset: number;
  file?: CloudObject;
}

export interface QuotaInfo {
  totalBytes: number | null;
  usedBytes: number | null;
}

export interface HealthReport {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface ChangeEvent {
  type: 'created' | 'updated' | 'deleted';
  object: CloudObject;
}

export interface ChangePage {
  changed: CloudObject[];
  removed: string[];
  cursor: string;
  more: boolean;
}

/**
 * The provider contract. Adapters translate provider APIs into this interface
 * and NOTHING above this layer knows provider names. All errors thrown must
 * be ProviderError instances.
 */
export interface CloudProvider {
  readonly id: string; // 'mega' | 'gdrive' | ...
  readonly capabilities: ProviderCapabilities;

  /** Exchange initial credentials for a persistable AuthState. */
  authenticate(creds: ProviderCredentials): Promise<AuthState>;
  /** Refresh a previously stored AuthState (OAuth refresh, session renewal). */
  refresh(state: AuthState): Promise<AuthState>;

  listFolders(parentId: string | null): Promise<CloudObject[]>;
  listFiles(parentId: string | null): Promise<CloudObject[]>;
  /**
   * Find folders anywhere in the account by name substring. Lets the UI reach
   * folders that aren't under the browsable root (e.g. Google Drive "Computers").
   */
  searchFolders?(query: string): Promise<CloudObject[]>;
  /** The id 'root' stands for the top folder of the account. */
  getMetadata(id: string): Promise<CloudObject>;
  /** Which of these folders have folders inside, for the + in the folder tree. */
  withSubfolders?(ids: string[]): Promise<Set<string>>;
  /** Bytes in a folder and everything below it, only where that is known at once. */
  folderSize?(id: string): number;

  /** Every folder and file that is not in the trash, in pages, for the file list in the database. */
  listAll?(): AsyncIterable<CloudObject[]>;
  /** Where "now" is in the change feed. Only together with `changes`. */
  startCursor?(): Promise<string>;
  /** What changed since the cursor. `removed` includes what went to the trash. */
  changes?(cursor: string): Promise<ChangePage>;

  /** Ranged decrypted/plain download stream. Range required when capabilities.rangeDownload. */
  downloadStream(id: string, range?: ByteRange): Promise<Readable>;

  /**
   * Where the raw bytes are and how to decrypt them, so a worker thread can download
   * them without going through this provider. Only sources that support it.
   */
  rawDownload?(id: string): Promise<RawSource>;
  /** The address a worker thread PUTs chunks to (with Content-Range), for this session. */
  rawUploadUrl?(session: UploadSession): string;
  /** Turn the reply to such a PUT into a chunk result, or throw the right error. */
  rawUploadResult?(reply: RawReply): Promise<ChunkResult>;

  /**
   * A small file in one request, together with its name, folder and date. Not resumable,
   * and a request lost on the way may still have arrived: look with findByName before sending again.
   */
  uploadWhole?(meta: UploadMeta, body: Buffer): Promise<CloudObject>;
  /** Files (not folders) with exactly this name in a folder. */
  findByName?(parentId: string, name: string): Promise<CloudObject[]>;
  createUpload(meta: UploadMeta): Promise<UploadSession>;
  /** Upload one chunk. Sequential offsets unless capabilities.parallelUpload. */
  uploadChunk(session: UploadSession, buf: Buffer, offset: number, totalSize: number): Promise<ChunkResult>;
  /** Probe/complete a session (restart recovery: "how much did you get?"). */
  probeUpload(session: UploadSession, totalSize: number): Promise<UploadProbe>;
  completeUpload(session: UploadSession): Promise<CloudObject>;
  abortUpload(session: UploadSession): Promise<void>;

  /** Post-upload verification data (checksum fetch etc.). */
  verify(id: string): Promise<CloudObject>;

  quota(): Promise<QuotaInfo>;
  copy(id: string, newParentId: string): Promise<CloudObject>;
  move(id: string, newParentId: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  /** Set only the last-modified time of an existing object. Content is untouched. */
  setModified?(id: string, modified: Date): Promise<void>;
  /** Goes to the provider's trash where there is one (capabilities.softDelete). */
  delete(id: string): Promise<void>;
  /** Null when it no longer exists at all. */
  inTrash?(id: string): Promise<boolean | null>;
  restore?(id: string, parentId: string): Promise<void>;
  /** Delete for good. Only for what is in the trash. */
  purge?(id: string): Promise<void>;
  createFolder(parentId: string | null, name: string): Promise<CloudObject>;

  /** Optional change feed. Present only when capabilities.changeFeed. */
  watch?(folderId: string | null): AsyncIterable<ChangeEvent>;

  /** Cheap liveness/latency probe for the health dashboard. */
  health(): Promise<HealthReport>;
}
