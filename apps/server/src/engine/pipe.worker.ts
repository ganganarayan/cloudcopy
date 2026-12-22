/**
 * Moves one file's bytes: ranged downloads from the source, AES-128-CTR decryption, MD5,
 * and PUTs of whole chunks to the destination's upload address.
 *
 * It runs in its own worker thread on purpose. The main thread holds a large live heap
 * (the whole MEGA file tree), and every buffer of downloaded data made V8 run full garbage
 * collections over that heap, which took the server's CPU. Here the heap is tiny, so the
 * same buffers cost next to nothing, and the main thread only sees small messages.
 *
 * Imports only node built-ins, so the build emits it as one file.
 */
import { createDecipheriv, createHash, type Hash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';

export interface PipeInit {
  url: string;
  key: Uint8Array;
  nonce: Uint8Array;
  size: number;
  start: number;
  chunkSize: number;
  /** Chunks downloaded ahead of the one being uploaded. */
  ahead: number;
  /** Size of one ranged request; a chunk is fetched as several in parallel. */
  partSize: number;
  /** Ranged requests in flight for this file. */
  connections: number;
  uploadUrl: string;
  md5: boolean;
  stallMs: number;
}

export type PipeRequest =
  | { id: number; t: 'next' }
  | { id: number; t: 'put'; offset: number; skip: number }
  | { id: number; t: 'release'; offset: number };

export type PipeReply =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; code: string; message: string; retryAfterMs?: number };

/** The CTR counter block for a byte offset (a multiple of 16). */
export function counterBlock(nonce: Uint8Array, offset: number): Buffer {
  const iv = Buffer.alloc(16);
  iv.set(nonce.subarray(0, 8), 0);
  iv.writeBigUInt64BE(BigInt(Math.floor(offset / 16)), 8);
  return iv;
}

const STEP = 1024 * 1024;

/**
 * Decrypt bytes that start at `offset` of the file (a multiple of 16), in place, a
 * megabyte at a time, so no second copy of the chunk is ever held.
 */
export function decryptAt(key: Uint8Array, nonce: Uint8Array, offset: number, data: Uint8Array): Buffer {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const d = createDecipheriv('aes-128-ctr', key, counterBlock(nonce, offset));
  for (let at = 0; at < buf.length; at += STEP) {
    const part = buf.subarray(at, Math.min(at + STEP, buf.length));
    d.update(part).copy(part);
  }
  return buf;
}

class PipeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A simple counting semaphore. */
class Gate {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}
  async take(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

interface Chunk {
  offset: number;
  length: number;
  ready: Promise<Buffer>;
  data?: Buffer;
}

export class Pipe {
  private readonly chunks = new Map<number, Chunk>();
  private readonly gate: Gate;
  private readonly md5: Hash | null;
  private readonly abort = new AbortController();
  /** Next offset to download. */
  private planned: number;
  /** Next offset to hand out. */
  private cursor: number;

  constructor(private readonly init: PipeInit) {
    this.gate = new Gate(Math.max(1, init.connections));
    this.md5 = init.md5 && init.start === 0 ? createHash('md5') : null;
    this.planned = init.start;
    this.cursor = init.start;
  }

  close(): void {
    this.abort.abort();
  }

  /** The next decrypted chunk, or null at the end (with the MD5 when it covers the whole file). */
  async next(): Promise<{ offset: number; length: number } | { end: true; md5?: string }> {
    if (this.cursor >= this.init.size) return { end: true, md5: this.md5?.digest('hex') };
    this.plan();
    const chunk = this.chunks.get(this.cursor);
    if (!chunk) throw new PipeError('unknown', `chunk at ${this.cursor} was not planned`);
    chunk.data = await chunk.ready;
    this.md5?.update(chunk.data);
    this.cursor += chunk.length;
    this.plan();
    return { offset: chunk.offset, length: chunk.length };
  }

  release(offset: number): void {
    this.chunks.delete(offset);
  }

  /** PUT a chunk (from `skip` bytes in) to the upload address. Replies are passed on as they are. */
  async put(offset: number, skip: number): Promise<{ status: number; range: string | null; retryAfter: string | null; body: string }> {
    const chunk = this.chunks.get(offset);
    if (!chunk?.data) throw new PipeError('unknown', `chunk at ${offset} is not here`);
    const body = chunk.data.subarray(skip);
    const first = offset + skip;
    let res: Response;
    try {
      res = await fetch(this.init.uploadUrl, {
        method: 'PUT',
        headers: {
          'content-length': String(body.length),
          'content-range': body.length > 0 ? `bytes ${first}-${first + body.length - 1}/${this.init.size}` : `bytes */${this.init.size}`,
        },
        body,
        signal: this.abort.signal,
      });
    } catch (err) {
      throw new PipeError('network', `Upload connection failed: ${(err as Error).message}`);
    }
    return {
      status: res.status,
      range: res.headers.get('range'),
      retryAfter: res.headers.get('retry-after'),
      body: await res.text().catch(() => ''),
    };
  }

  /** Start downloading every chunk within reach, so `ahead` wait behind the current one. */
  private plan(): void {
    const { size, chunkSize, ahead } = this.init;
    while (this.planned < size && this.planned < this.cursor + (ahead + 1) * chunkSize) {
      const offset = this.planned;
      const length = Math.min(chunkSize, size - offset);
      const ready = this.download(offset, length);
      ready.catch(() => {}); // reported when its turn comes
      this.chunks.set(offset, { offset, length, ready });
      this.planned += length;
    }
  }

  private async download(offset: number, length: number): Promise<Buffer> {
    const buf = Buffer.allocUnsafe(length);
    const parts: Promise<void>[] = [];
    for (let at = 0; at < length; at += this.init.partSize) {
      const n = Math.min(this.init.partSize, length - at);
      parts.push(this.fetchPart(buf, at, offset + at, n));
    }
    await Promise.all(parts);
    return decryptAt(this.init.key, this.init.nonce, offset, buf);
  }

  /** One ranged request into its place in the chunk, retried a few times. */
  private async fetchPart(buf: Buffer, into: number, from: number, length: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      await this.gate.take();
      try {
        await this.fetchOnce(buf, into, from, length);
        return;
      } catch (err) {
        const e = err instanceof PipeError ? err : new PipeError('network', (err as Error).message);
        if (this.abort.signal.aborted || attempt >= 4 || !['network', 'server'].includes(e.code)) throw e;
      } finally {
        this.gate.give();
      }
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }

  private async fetchOnce(buf: Buffer, into: number, from: number, length: number): Promise<void> {
    const ac = new AbortController();
    const stop = () => ac.abort();
    this.abort.signal.addEventListener('abort', stop, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(stop, this.init.stallMs);
    };
    try {
      arm();
      let res: Response;
      try {
        res = await fetch(`${this.init.url}/${from}-${from + length - 1}`, { signal: ac.signal });
      } catch (err) {
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        throw new PipeError('network', `Download connection failed: ${(err as Error).message} ${cause?.code ?? cause?.message ?? ''}`.trim());
      }
      if (res.status === 509) {
        const left = Number(res.headers.get('x-mega-time-left') ?? 0);
        await res.body?.cancel().catch(() => {});
        throw new PipeError('quota_exceeded', `Source bandwidth limit reached, ${left} seconds until it resets`, left * 1000 || undefined);
      }
      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => {});
        // An expired address answers 403 or 404: a fresh one comes with the next try of the file.
        throw new PipeError(res.status >= 500 ? 'server' : 'network', `Source returned ${res.status}`);
      }
      if (!res.body) throw new PipeError('network', 'Source sent no body');
      let pos = 0;
      try {
        for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
          arm();
          if (pos + piece.length > length) throw new PipeError('server', 'Source sent more than was asked for');
          buf.set(piece, into + pos);
          pos += piece.length;
        }
      } catch (err) {
        if (err instanceof PipeError) throw err;
        throw new PipeError('network', ac.signal.aborted ? 'Download stalled: no data received' : `Download broke off: ${(err as Error).message}`);
      }
      if (pos !== length) throw new PipeError('network', `Download ended early: ${pos} of ${length} bytes`);
    } finally {
      clearTimeout(timer);
      this.abort.signal.removeEventListener('abort', stop);
    }
  }
}

if (parentPort && workerData) {
  const port = parentPort;
  const pipe = new Pipe(workerData as PipeInit);
  port.on('message', (msg: PipeRequest | { t: 'close' }) => {
    if (msg.t === 'close') {
      pipe.close();
      return;
    }
    if (msg.t === 'release') {
      pipe.release(msg.offset);
      return;
    }
    const work = msg.t === 'next' ? pipe.next() : pipe.put(msg.offset, msg.skip);
    work.then(
      (value) => port.postMessage({ id: msg.id, ok: true, value } satisfies PipeReply),
      (err: unknown) => {
        const e = err instanceof PipeError ? err : new PipeError('unknown', (err as Error)?.message ?? String(err));
        port.postMessage({ id: msg.id, ok: false, code: e.code, message: e.message, retryAfterMs: e.retryAfterMs } satisfies PipeReply);
      },
    );
  });
}
