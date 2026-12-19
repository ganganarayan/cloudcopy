import { afterEach, describe, expect, it, vi } from 'vitest';
import { MutableFile, type Storage } from 'megajs';
import { GDriveProvider } from '../src/providers/gdrive/gdrive.provider.js';
import { MegaProvider, fingerprintMtime, originalModified } from '../src/providers/mega/mega.provider.js';

/** Build a fingerprint the way the MEGA SDK does (Serialize64: length, then little-endian). */
function fingerprint(mtime: number): string {
  const value: number[] = [];
  for (let v = mtime; v > 0; v = Math.floor(v / 256)) value.push(v % 256);
  const crc = Buffer.from('fbefbeff00112233445566778899aabb', 'hex'); // gives '-' and '_' in base64url
  return Buffer.concat([crc, Buffer.from([value.length, ...value])]).toString('base64url');
}

const UPLOADED = 1_733_000_000;
const file = (attributes: unknown, timestamp = UPLOADED) => originalModified({ attributes, timestamp } as never);

describe('MEGA original modified time', () => {
  it('decodes the SDK byte layout', () => {
    // 1700000000 = 0x6553F100 -> 04 00 F1 53 65
    const raw = Buffer.concat([Buffer.alloc(16), Buffer.from([0x04, 0x00, 0xf1, 0x53, 0x65])]);
    expect(fingerprintMtime(raw.toString('base64url'))).toBe(1_700_000_000);
    for (const t of [1, 255, 65_536, 1_551_675_967, 4_294_967_296]) expect(fingerprintMtime(fingerprint(t))).toBe(t);
  });

  it('prefers the fingerprint, then the old t attribute, then the upload time', () => {
    expect(file({ n: 'x', c: fingerprint(1_551_675_967), t: 5 })).toEqual(new Date(1_551_675_967_000));
    expect(file({ n: 'x', t: 1_400_000_000 })).toEqual(new Date(1_400_000_000_000));
    expect(file({ n: 'x', t: 'tag1,tag2' })).toEqual(new Date(UPLOADED * 1000)); // newer clients: tags
    expect(file({ n: 'x' })).toEqual(new Date(UPLOADED * 1000));
    expect(file(undefined)).toEqual(new Date(UPLOADED * 1000));
    expect(file(undefined, 0)).toBeUndefined();
  });

  it('falls back on damaged or empty fingerprints', () => {
    const negative = Buffer.concat([Buffer.alloc(16), Buffer.from([8]), Buffer.alloc(8, 0xff)]).toString('base64url');
    const cut = Buffer.from(fingerprint(1_551_675_967), 'base64url').subarray(0, 18).toString('base64url');
    for (const c of ['', 'abc', '!!!', 42, null, fingerprint(0), negative, cut]) {
      expect(file({ n: 'x', c })).toEqual(new Date(UPLOADED * 1000));
    }
  });

  it('reads it through megajs decryption and the provider', async () => {
    // Encrypted exactly as stored in MEGA, then decoded by the installed megajs.
    const { File } = await import('megajs');
    const { createCipheriv } = await import('node:crypto');
    const key = Buffer.alloc(32, 9);
    const aesKey = Buffer.alloc(16, 0); // megajs: first half XOR second half
    const plain = MutableFile.packAttributes({ n: 'x.txt', c: fingerprint(1_551_675_967) } as never);
    const cipher = createCipheriv('aes-128-cbc', aesKey, Buffer.alloc(16)).setAutoPadding(false);
    const at = Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64url');
    const node = new File({ downloadId: 'aaaaaaaa', key } as never);
    node.timestamp = UPLOADED;
    (node as unknown as { decryptAttributes(a: string): void }).decryptAttributes(at);
    const provider = new MegaProvider({ files: { n1: node } } as unknown as Storage);
    const meta = await provider.getMetadata('n1');
    expect(meta.name).toBe('x.txt');
    expect(meta.modified).toEqual(new Date(1_551_675_967_000));
  });
});

describe('Drive modifiedTime', () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Promise.resolve(new Response('{}', { status: 200, headers: { location: 'https://upload.example/s' } }));
    });
    const p = new GDriveProvider({ clientId: 'a', clientSecret: 'b', redirectUri: 'c' });
    (p as unknown as { token: () => Promise<string> }).token = () => Promise.resolve('test');
    return { p, calls };
  }

  it('is sent as ISO-8601 UTC when the session is created', async () => {
    const { p, calls } = setup();
    const modified = new Date('2019-03-04T10:36:07+05:30');
    await p.createUpload({ name: 'x.txt', parentId: 'f', size: 3, modified });
    await p.createUpload({ name: 'y.txt', parentId: 'f', size: 3 });
    expect(calls[0]!.body).toEqual({ name: 'x.txt', parents: ['f'], modifiedTime: '2019-03-04T05:06:07.000Z' });
    expect(calls[1]!.body).toEqual({ name: 'y.txt', parents: ['f'] });
  });

  it('lists files without folders, and deletes to the trash', async () => {
    const { p, calls } = setup();
    await p.listFiles('f');
    await p.delete('id1');
    expect(new URL(calls[0]!.url).searchParams.get('q')).toContain("mimeType != 'application/vnd.google-apps.folder'");
    expect(calls[1]).toMatchObject({ method: 'PATCH', body: { trashed: true } });
  });

  it('setModified changes nothing but the date', async () => {
    const { p, calls } = setup();
    await p.setModified('id1', new Date('2019-03-04T05:06:07Z'));
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: { modifiedTime: '2019-03-04T05:06:07.000Z' } });
    expect(calls[0]!.url).toContain('/drive/v3/files/id1?');
  });
});
