import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decrypt as megaDecrypt } from 'megajs';
import { ProviderError } from '@cloudcopy/provider-sdk';
import { fetchWhole } from '../src/engine/quick.js';
import { megaKeyParts } from '../src/providers/mega/mega.provider.js';

const fileKey = randomBytes(32);
const cipher = randomBytes(1234567);
let plain: Buffer;
let server: Server;
let base = '';
let status = 200;

beforeAll(async () => {
  const d = megaDecrypt(fileKey, { disableVerification: true } as never) as unknown as NodeJS.ReadWriteStream;
  const out: Buffer[] = [];
  d.on('data', (b: Buffer) => out.push(b));
  const done = new Promise((r) => d.on('end', r));
  d.end(Buffer.from(cipher));
  await done;
  plain = Buffer.concat(out);
  server = createServer((req, res) => {
    if (status !== 200) {
      res.writeHead(status, { 'x-mega-time-left': '30' }).end();
      return;
    }
    const m = /\/(\d+)-(\d+)$/.exec(req.url ?? '');
    res.end(cipher.subarray(Number(m![1]), Number(m![2]) + 1));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

function raw() {
  return { url: base + '/f', size: cipher.length, ...megaKeyParts(fileKey) };
}

describe('small files the short way', () => {
  it('downloads and decrypts a whole file with its MD5', async () => {
    status = 200;
    const { body, md5 } = await fetchWhole(raw(), cipher.length);
    expect(body.equals(plain)).toBe(true);
    expect(md5).toBe(createHash('md5').update(plain).digest('hex'));
  });

  it('reports the source bandwidth limit with its wait', async () => {
    status = 509;
    const err = await fetchWhole(raw(), cipher.length).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('quota_exceeded');
    expect((err as ProviderError).retryAfterMs).toBe(30_000);
  });

  it('refuses a short answer', async () => {
    status = 200;
    const err = await fetchWhole(raw(), cipher.length + 16).catch((e: unknown) => e);
    expect((err as ProviderError).code).toBe('network');
  });
});
