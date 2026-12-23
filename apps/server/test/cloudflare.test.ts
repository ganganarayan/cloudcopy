import { createCipheriv, createHash, randomBytes, webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CloudflarePipe } from '../src/engine/cloudflare-pipe.js';
import type { ChunkJob, CloudflareRoute } from '../src/services/cloudflare.service.js';

// The Worker's files are plain JavaScript outside this package: loaded untyped.
const files: Record<string, string> = { 'md5.mjs': '../../../deploy/cloudflare/md5.mjs', 'core.mjs': '../../../deploy/cloudflare/core.mjs' };
const load = (name: string): Promise<any> => import(/* @vite-ignore */ new URL(files[name]!, import.meta.url).href);

const MiB = 1024 * 1024;

function megaEncrypt(plain: Buffer, key: Buffer, nonce: Buffer): Buffer {
  const iv = Buffer.alloc(16);
  nonce.copy(iv, 0, 0, 8);
  return Buffer.concat([createCipheriv('aes-128-ctr', key, iv).update(plain)]);
}

/** MEGA serving ranges as /start-end, and Drive keeping what each PUT carries. */
function fakeClouds(cipher: Buffer, opts: { failFirstRead?: boolean } = {}) {
  const received: { range: string; bytes: Buffer }[] = [];
  let reads = 0;
  const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: ReadableStream<Uint8Array> }) => {
    if (init?.method === 'PUT') {
      const parts: Uint8Array[] = [];
      const reader = init.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      const range = init.headers!['content-range']!;
      received.push({ range, bytes: Buffer.concat(parts) });
      const [, , last, total] = /bytes (\d+)-(\d+)\/(\d+)/.exec(range)!.map(Number);
      return last! + 1 === total
        ? new Response('{"id":"drive-file"}', { status: 200 })
        : new Response('', { status: 308, headers: { range: `bytes=0-${last}` } });
    }
    reads++;
    if (opts.failFirstRead && reads === 1) return new Response('busy', { status: 503 });
    const [from, to] = /\/(\d+)-(\d+)$/.exec(url)!.slice(1).map(Number);
    return new Response(cipher.subarray(from, to! + 1), { status: 206 });
  };
  const makeBody = (readable: ReadableStream<Uint8Array>) => ({ body: readable });
  return { fetch, makeBody, subtle: webcrypto.subtle, received };
}

describe('Cloudflare Worker MD5', () => {
  it('matches node over pieces of any size, carried between requests', async () => {
    const { Md5, md5Start } = await load('md5.mjs');
    const data = randomBytes(3 * MiB + 1234);
    for (const sizes of [[data.length], [64, 1, 63, 1000, 200_000], [1, 1, 1, 5000, 55, 56, 57]]) {
      const h = new Md5(md5Start());
      let at = 0;
      for (const n of sizes) {
        h.update(data.subarray(at, at + n));
        at += n;
      }
      h.update(data.subarray(at));
      expect(h.hex()).toBe(createHash('md5').update(data).digest('hex'));
    }
    // Stopped after whole blocks and taken up again from the saved state.
    const first = new Md5(md5Start());
    first.update(data.subarray(0, MiB));
    const again = new Md5(JSON.parse(JSON.stringify(first.state())));
    again.update(data.subarray(MiB));
    expect(again.hex()).toBe(createHash('md5').update(data).digest('hex'));
    expect(new Md5(md5Start()).hex()).toBe(createHash('md5').digest('hex'));
  });
});

describe('Cloudflare Worker piece', () => {
  const key = randomBytes(16);
  const nonce = randomBytes(8);
  const size = 10 * MiB + 777;
  const plain = randomBytes(size);
  const cipher = megaEncrypt(plain, key, nonce);

  /** The app's side, with the Worker's handleChunk where the HTTPS request would be. */
  async function run(clouds: ReturnType<typeof fakeClouds>, piece: number, start = 0) {
    const { handleChunk } = await load('core.mjs');
    const route = { chunk: (job: ChunkJob) => handleChunk({ ...job, partBytes: MiB, connections: 3 }, clouds) } as unknown as CloudflareRoute;
    const pipe = new CloudflarePipe(route, { url: 'https://mega.example/dl', key, nonce, size }, { start, uploadUrl: 'https://drive.example/up', md5: start === 0, piece });
    let last: { status: number } | undefined;
    for await (const c of pipe.chunks()) {
      last = await pipe.put(c.offset, c.length, 0);
      pipe.release(c.offset);
    }
    return { pipe, last };
  }

  it('decrypts and uploads every piece, and checks the whole file', async () => {
    const clouds = fakeClouds(cipher);
    const { pipe, last } = await run(clouds, 4 * MiB);
    expect(last?.status).toBe(200);
    expect(clouds.received.map((r) => r.range)).toEqual([
      `bytes 0-${4 * MiB - 1}/${size}`,
      `bytes ${4 * MiB}-${8 * MiB - 1}/${size}`,
      `bytes ${8 * MiB}-${size - 1}/${size}`,
    ]);
    expect(Buffer.concat(clouds.received.map((r) => r.bytes)).equals(plain)).toBe(true);
    expect(pipe.md5).toBe(createHash('md5').update(plain).digest('hex'));
  });

  it('sends only the rest of a piece Drive took part of, and retries a busy source', async () => {
    const { handleChunk } = await load('core.mjs');
    const clouds = fakeClouds(cipher, { failFirstRead: true });
    const reply = await handleChunk(
      { url: 'https://mega.example/dl', key: key.toString('base64'), nonce: nonce.toString('base64'), size, offset: 4 * MiB, length: 4 * MiB, skip: 1000, uploadUrl: 'https://drive.example/up', md5: null, partBytes: MiB },
      clouds,
    );
    expect(reply.status).toBe(308);
    expect(clouds.received[0]!.range).toBe(`bytes ${4 * MiB + 1000}-${8 * MiB - 1}/${size}`);
    expect(clouds.received[0]!.bytes.equals(plain.subarray(4 * MiB + 1000, 8 * MiB))).toBe(true);
  });

  it('resumes a file without a checksum', async () => {
    const clouds = fakeClouds(cipher);
    const { pipe, last } = await run(clouds, 4 * MiB, 4 * MiB);
    expect(last?.status).toBe(200);
    expect(Buffer.concat(clouds.received.map((r) => r.bytes)).equals(plain.subarray(4 * MiB))).toBe(true);
    expect(pipe.md5).toBeUndefined();
  });
});
