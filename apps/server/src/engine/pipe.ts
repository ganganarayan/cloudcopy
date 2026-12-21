import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ProviderError, type ProviderErrorCode, type RawReply, type RawSource } from '@cloudcopy/provider-sdk';
import type { PipeInit, PipeReply, PipeRequest } from './pipe.worker.js';

/** Tuning of the worker path. Chunks are a multiple of 256 KiB, as Drive requires. */
// Each file holds at most (ahead + 2) chunks: about 24 MB. Workers are threads of this
// process, so 8 files must fit next to the main thread on a 2 GB machine.
export const PIPE = {
  chunkSize: 8 * 1024 * 1024,
  ahead: 1,
  partSize: 2 * 1024 * 1024,
  connections: 6,
  stallMs: 120_000,
};

// Built next to the bundle as pipe.worker.js (see tsup.config.ts).
const WORKER_URL = new URL('./pipe.worker.js', import.meta.url);

/** False where the worker was not built (tests, running from sources): then the old path is used. */
export function pipeAvailable(): boolean {
  try {
    return WORKER_URL.protocol === 'file:' && existsSync(fileURLToPath(WORKER_URL));
  } catch {
    return false;
  }
}

const CODES: ProviderErrorCode[] = ['network', 'server', 'rate_limited', 'quota_exceeded', 'not_found', 'unknown'];

/** One file's bytes, moved by a worker thread. The main thread only sends small messages. */
export class PipeClient {
  private readonly worker: Worker;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private dead: Error | null = null;

  constructor(source: RawSource, opts: { start: number; uploadUrl: string; md5: boolean }) {
    const init: PipeInit = {
      url: source.url,
      key: new Uint8Array(source.key),
      nonce: new Uint8Array(source.nonce),
      size: source.size,
      start: opts.start,
      uploadUrl: opts.uploadUrl,
      md5: opts.md5,
      ...PIPE,
    };
    this.worker = new Worker(WORKER_URL, { workerData: init });
    this.worker.unref();
    this.worker.on('message', (reply: PipeReply) => {
      const w = this.waiting.get(reply.id);
      if (!w) return;
      this.waiting.delete(reply.id);
      if (reply.ok) w.resolve(reply.value);
      else {
        const code = CODES.includes(reply.code as ProviderErrorCode) ? (reply.code as ProviderErrorCode) : 'unknown';
        w.reject(new ProviderError(code, reply.message, { retryAfterMs: reply.retryAfterMs }));
      }
    });
    const fail = (err: Error) => {
      this.dead ??= new ProviderError('network', `Transfer worker stopped: ${err.message}`);
      for (const w of this.waiting.values()) w.reject(this.dead);
      this.waiting.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', (code) => fail(new Error(`exit ${code}`)));
  }

  private ask<T>(req: PipeRequest extends infer R ? (R extends PipeRequest ? Omit<R, 'id'> : never) : never): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ ...req, id });
    });
  }

  /** The decrypted chunks, in order. Their bytes stay in the worker. */
  async *chunks(): AsyncGenerator<{ offset: number; length: number }> {
    for (;;) {
      const r = await this.ask<{ offset: number; length: number } | { end: true; md5?: string }>({ t: 'next' });
      if ('end' in r) {
        this.md5 = r.md5;
        return;
      }
      yield r;
    }
  }

  /** Set once chunks() has ended: the MD5 of the whole file, when it was read from the start. */
  md5: string | undefined;

  put(offset: number, skip: number): Promise<RawReply> {
    return this.ask<RawReply>({ t: 'put', offset, skip });
  }

  release(offset: number): void {
    if (!this.dead) this.worker.postMessage({ t: 'release', offset });
  }

  close(): void {
    if (!this.dead) this.worker.postMessage({ t: 'close' });
    void this.worker.terminate().catch(() => {});
  }
}
