import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decrypt as megaDecrypt } from 'megajs';
import { Pipe, decryptAt, type PipeInit } from '../src/engine/pipe.worker.js';
import { megaKeyParts } from '../src/providers/mega/mega.provider.js';

const fileKey = randomBytes(32);
const cipher = randomBytes(3 * 1024 * 1024 + 4321); // not a whole number of chunks
let plain: Buffer;

async function megajsPlain(): Promise<Buffer> {
  const d = megaDecrypt(fileKey, { disableVerification: true } as never) as unknown as NodeJS.ReadWriteStream;
  const out: Buffer[] = [];
  d.on('data', (b: Buffer) => out.push(b));
  const done = new Promise((r) => d.on('end', r));
  d.end(Buffer.from(cipher)); // megajs decrypts in place
  await done;
  return Buffer.concat(out);
}

let server: Server;
let base = '';
const received = new Map<number, Buffer>();
let failNext = 0;

beforeAll(async () => {
  plain = await megajsPlain();
  server = createServer((req, res) => {
    if (req.method === 'GET') {
      if (failNext > 0) {
        failNext--;
        res.statusCode = 503;
        res.end();
        return;
      }
      const m = /\/(\d+)-(\d+)$/.exec(req.url ?? '');
      const [a, b] = [Number(m![1]), Number(m![2])];
      res.end(cipher.subarray(a, b + 1));
      return;
    }
    const parts: Buffer[] = [];
    req.on('data', (p: Buffer) => parts.push(p));
    req.on('end', () => {
      const r = /bytes (\d+)-(\d+)\/(\d+)/.exec(String(req.headers['content-range']));
      const body = Buffer.concat(parts);
      received.set(Number(r![1]), body);
      const end = Number(r![2]) + 1;
      if (end === Number(r![3])) res.writeHead(200).end('{"id":"x"}');
      else res.writeHead(308, { range: `bytes=0-${end - 1}` }).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

function init(start: number, md5 = true): PipeInit {
  return {
    url: `${base}/dl`,
    ...megaKeyParts(fileKey),
    size: cipher.length,
    start,
    chunkSize: 1024 * 1024,
    ahead: 2,
    partSize: 256 * 1024,
    connections: 3,
    uploadUrl: `${base}/up`,
    md5,
    stallMs: 5000,
  };
}

describe('transfer worker', () => {
  it('decrypts like megajs at any offset that is a multiple of 16', () => {
    const { key, nonce } = megaKeyParts(fileKey);
    for (const at of [0, 16, 4096, 1024 * 1024, Math.floor((cipher.length - 32) / 16) * 16]) {
      expect(decryptAt(key, nonce, at, Buffer.from(cipher.subarray(at))).equals(plain.subarray(at))).toBe(true);
    }
  });

  it('moves a whole file in order, with its MD5', async () => {
    received.clear();
    failNext = 2; // two failed ranged requests are retried
    const pipe = new Pipe(init(0));
    let last: unknown;
    for (;;) {
      const c = await pipe.next();
      if ('end' in c) {
        expect(c.md5).toBe(createHash('md5').update(plain).digest('hex'));
        break;
      }
      last = await pipe.put(c.offset, 0);
      pipe.release(c.offset);
    }
    expect((last as { status: number }).status).toBe(200);
    const got = Buffer.concat([...received.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]));
    expect(got.equals(plain)).toBe(true);
  });

  it('resumes from the middle and sends only the rest of a chunk when asked', async () => {
    received.clear();
    const start = 1024 * 1024 + 256 * 1024;
    const pipe = new Pipe(init(start));
    const c = await pipe.next();
    if ('end' in c) throw new Error('ended early');
    expect(c.offset).toBe(start);
    const reply = await pipe.put(c.offset, 512 * 1024);
    expect(reply.status).toBe(308);
    expect(received.get(start + 512 * 1024)!.equals(plain.subarray(start + 512 * 1024, start + c.length))).toBe(true);
    pipe.close();
    // Not read from the start: no MD5 to compare.
    const rest = new Pipe(init(start));
    for (;;) {
      const n = await rest.next();
      if ('end' in n) {
        expect(n.md5).toBeUndefined();
        break;
      }
      rest.release(n.offset);
    }
  });
});
