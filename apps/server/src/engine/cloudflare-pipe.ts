import type { RawReply, RawSource } from '@cloudcopy/provider-sdk';
import type { ChunkReply, CloudflareRoute, Md5State } from '../services/cloudflare.service.js';

/** A piece per request to the Worker: Cloudflare refuses a body over 100 MB. A multiple of 256 KiB, as Drive requires. */
export const CF_PIECE = 64 * 1024 * 1024;

const MD5_START: Md5State = { h: [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476], n: 0 };

/**
 * One file's bytes, moved by the Cloudflare Worker: the same shape as PipeClient, so the
 * engine sends, retries and checkpoints pieces as it does for the worker thread. Nothing
 * of the file passes through this process: chunks() only plans, put() asks the Worker.
 */
export class CloudflarePipe {
  private readonly abort = new AbortController();
  /** The MD5 state at the start of each piece; only when the file is read from its start. */
  private readonly states = new Map<number, Md5State | null>();
  private digest: string | undefined;

  constructor(
    private readonly route: CloudflareRoute,
    private readonly source: RawSource,
    private readonly opts: { start: number; uploadUrl: string; md5: boolean; piece?: number },
  ) {
    if (opts.md5 && opts.start === 0) this.states.set(0, MD5_START);
  }

  async *chunks(): AsyncGenerator<{ offset: number; length: number }> {
    const piece = this.opts.piece ?? CF_PIECE;
    for (let offset = this.opts.start; offset < this.source.size; offset += piece) {
      yield { offset, length: Math.min(piece, this.source.size - offset) };
    }
    this.md5 = this.digest;
  }

  /** Set once chunks() has ended: the MD5 of the whole file, when it was read from the start. */
  md5: string | undefined;

  async put(offset: number, length: number, skip: number): Promise<RawReply> {
    const reply: ChunkReply = await this.route.chunk(
      {
        url: this.source.url,
        key: this.source.key.toString('base64'),
        nonce: this.source.nonce.toString('base64'),
        size: this.source.size,
        offset,
        length,
        skip,
        uploadUrl: this.opts.uploadUrl,
        md5: this.states.get(offset) ?? null,
      },
      this.abort.signal,
    );
    // A retry of the same piece sends the same state again, so it is counted once.
    if (reply.md5Hex) this.digest = reply.md5Hex;
    else if (this.states.has(offset)) this.states.set(offset + length, reply.md5 ?? null);
    return { status: reply.status, range: reply.range, retryAfter: reply.retryAfter, body: reply.body };
  }

  release(offset: number): void {
    this.states.delete(offset);
  }

  close(): void {
    this.abort.abort();
  }
}
