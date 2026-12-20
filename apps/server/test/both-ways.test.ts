import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decrypt, Storage } from 'megajs';
import { GDriveProvider } from '../src/providers/gdrive/gdrive.provider.js';
import { crc32, Fingerprint } from '../src/providers/mega/fingerprint.js';
import { fingerprintMtime, MegaProvider } from '../src/providers/mega/mega.provider.js';
import { genBytes } from './fakes.js';

async function drain(s: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

describe('MEGA fingerprint', () => {
  const when = new Date('2019-03-04T05:06:07.000Z');
  it('has the standard crc32', () => {
    expect(crc32([Buffer.from('1234'), Buffer.from('56789')])).toBe(0xcbf43926);
  });
  it('holds the date, and does not depend on how the file was cut up', () => {
    for (const size of [0, 5, 16, 17, 8192, 8193, 300_000]) {
      const data = genBytes(size);
      const whole = new Fingerprint(size);
      whole.add(data, 0);
      const pieces = new Fingerprint(size);
      for (let i = 0; i < size; i += 777) pieces.add(data.subarray(i, i + 777), i);
      expect(pieces.serialize(when), `size ${size}`).toBe(whole.serialize(when));
      expect(fingerprintMtime(whole.serialize(when))).toBe(when.getTime() / 1000);
    }
  });
  it('keeps the bytes of a tiny file as they are', () => {
    const f = new Fingerprint(3);
    f.add(Buffer.from('abc'), 0);
    expect(Buffer.from(f.serialize(when), 'base64url').subarray(0, 16).toString()).toBe(`abc${'\0'.repeat(13)}`);
  });
});

/** The real megajs, with MEGA's servers replaced by ones that keep what they are sent. */
function megaAccount(opts: { failUploads?: boolean; full?: boolean } = {}) {
  const storage = new Storage({ autologin: false, autoload: false, keepalive: false } as never);
  const same = (b: Buffer) => b;
  Object.assign(storage, { aes: { encryptECB: same, decryptECB: same }, user: 'me', shareKeys: {}, mounts: [], status: 'ready' });
  const add = (f: object) => (storage as unknown as { _importFile(f: object): unknown })._importFile(f);
  add({ h: 'top', t: 2 });
  add({ h: 'bin', t: 4 });

  const parts = new Map<number, Buffer>();
  let size = 0;
  let seq = 0;
  const api = storage.api as unknown as Record<string, unknown>;
  api.request = (req: { a: string; s: number; t: string; n: unknown }, cb?: (e: Error | null, r?: unknown) => void) => {
    const answer = (e: Error | null, r?: unknown) => (cb ? void setTimeout(() => cb(e, r), 1) : e ? Promise.reject(e) : Promise.resolve(r));
    if (req.a === 'u') {
      size = req.s;
      return opts.full ? answer(new Error('EOVERQUOTA (-17): Quota exceeded')) : answer(null, { p: 'https://up.example' });
    }
    if (req.a === 'p') {
      const n = (req.n as { a: string; k: string; t: number }[])[0]!;
      return answer(null, { f: [{ h: `node${++seq}`, p: req.t, t: n.t, a: n.a, k: `me:${n.k}`, s: size, ts: 1 }] });
    }
    return answer(null, {});
  };
  api.fetch = async (url: string, init: { body: Buffer }) => {
    if (opts.failUploads) throw new Error('fetch failed');
    parts.set(Number(url.split('/').pop()), Buffer.from(init.body));
    const got = [...parts.values()].reduce((a, b) => a + b.length, 0);
    return new Response(got >= size ? Buffer.from('completion-token') : null);
  };
  const stored = () => Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, b]) => b));
  return { storage, stored, mega: new MegaProvider(storage) };
}

describe('upload to MEGA', () => {
  const modified = new Date('2020-01-02T03:04:05.000Z');

  it('sends the file encrypted and whole, with its name and date, into the right folder', async () => {
    const { storage, stored, mega } = megaAccount();
    const folder = await mega.createFolder('root', 'Photos');
    const data = genBytes(3_000_000);
    const session = await mega.createUpload({ name: 'a.bin', parentId: folder.id, size: data.length, modified });
    let offset = 0;
    for (;;) {
      const r = await mega.uploadChunk(session, data.subarray(offset, offset + 1_048_576), offset);
      if (r.done) {
        expect(r.file).toMatchObject({ name: 'a.bin', size: data.length, modified, parentId: folder.id });
        const key = storage.files[r.file.id]!.key as Buffer;
        expect(stored().equals(data)).toBe(false);
        const plain = await drain(Readable.from([stored()]).pipe(decrypt(key)) as unknown as Readable);
        expect(plain.equals(data)).toBe(true);
        break;
      }
      offset = r.committedOffset;
      expect(await mega.probeUpload(session)).toEqual({ status: 'open', committedOffset: offset });
    }
    expect(await mega.probeUpload(session)).toMatchObject({ status: 'completed' });
    expect((await mega.listFiles(folder.id)).map((f) => f.name)).toEqual(['a.bin']);
    expect([...(await mega.withSubfolders(['root', folder.id]))]).toEqual(['root']);
    expect(mega.folderSize('root')).toBe(data.length);

    await mega.delete((await mega.listFiles(folder.id))[0]!.id);
    expect(await mega.listFiles(folder.id)).toEqual([]);
  });

  it('can send an empty file', async () => {
    const { mega } = megaAccount();
    const session = await mega.createUpload({ name: 'empty.txt', parentId: 'root', size: 0, modified });
    expect(await mega.completeUpload(session)).toMatchObject({ name: 'empty.txt', size: 0, modified });
  });

  it('says it when the account is full, and forgets uploads it does not know', async () => {
    const { mega } = megaAccount({ full: true });
    const session = await mega.createUpload({ name: 'a', parentId: 'root', size: 10 });
    await new Promise((r) => setTimeout(r, 20));
    await expect(mega.uploadChunk(session, Buffer.alloc(10), 0)).rejects.toMatchObject({ code: 'quota_exceeded' });
    await expect(mega.probeUpload(session)).rejects.toMatchObject({ code: 'unknown', message: expect.stringContaining('EOVERQUOTA') });
    expect(await mega.probeUpload({ sessionUri: 'mega-upload:gone' })).toMatchObject({ status: 'expired' });
    expect(() => mega.createUpload({ name: 'a', parentId: 'nowhere', size: 1 })).toThrow(/not found/);
  });
});

describe('file operations in MEGA', () => {
  it('moves, trashes, restores and deletes for good, and knows it at once', async () => {
    const { storage, mega } = megaAccount();
    const a = await mega.createFolder('root', 'A');
    const b = await mega.createFolder('root', 'B');
    const inner = await mega.createFolder(a.id, 'Inner');
    const all = async () => {
      const out: string[] = [];
      for await (const page of mega.listAll()) out.push(...page.map((o) => `${o.parentId}/${o.name}`));
      return out.sort();
    };
    expect(await all()).toEqual([`${a.id}/Inner`, 'top/A', 'top/B']);
    await mega.move(inner.id, b.id);
    expect(await mega.listFolders(a.id)).toEqual([]);
    expect((await mega.listFolders(b.id)).map((f) => f.name)).toEqual(['Inner']);
    await mega.move(inner.id, 'root');
    expect(await all()).toEqual(['top/A', 'top/B', 'top/Inner']);

    await expect(mega.purge(inner.id)).rejects.toThrow('not in the trash');
    await mega.delete(inner.id);
    expect(await mega.inTrash(inner.id)).toBe(true);
    expect(await all()).toEqual(['top/A', 'top/B']);
    await mega.restore(inner.id, b.id);
    expect(await mega.inTrash(inner.id)).toBe(false);
    expect((await mega.listFolders(b.id)).map((f) => f.name)).toEqual(['Inner']);

    await mega.delete(inner.id);
    await mega.purge(inner.id);
    expect(await mega.inTrash(inner.id)).toBeNull();
    expect(storage.trash.children ?? []).toEqual([]);
  });
});

describe('changes in Drive', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('tells deleted and trashed from changed, and where to go on', async () => {
    const p = new GDriveProvider({ clientId: 'a', clientSecret: 'b', redirectUri: 'c' });
    (p as unknown as { client: unknown }).client = { getAccessToken: () => Promise.resolve({ token: 't' }) };
    const file = { id: 'f', name: 'f.txt', mimeType: 'text/plain', size: '5', parents: ['top'] };
    vi.stubGlobal('fetch', async () =>
      Response.json({
        newStartPageToken: '9',
        changes: [
          { fileId: 'f', removed: false, file: { ...file, trashed: false } },
          { fileId: 'g', removed: false, file: { ...file, id: 'g', trashed: true } },
          { fileId: 'h', removed: true },
          { changeType: 'drive' },
        ],
      }),
    );
    expect(await p.changes('1')).toMatchObject({ changed: [{ id: 'f', size: 5, parentId: 'top' }], removed: ['g', 'h'], cursor: '9', more: false });
  });
});

describe('download from Drive', () => {
  afterEach(() => vi.unstubAllGlobals());
  const drive = () => {
    const p = new GDriveProvider({ clientId: 'a', clientSecret: 'b', redirectUri: 'c' });
    (p as unknown as { client: unknown }).client = { getAccessToken: () => Promise.resolve({ token: 't' }) };
    return p;
  };
  const data = randomBytes(5000);

  it('asks for exactly the part that is needed', async () => {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('range')!)!;
      return new Response(data.subarray(Number(a), Number(b) + 1), { status: 206 });
    });
    expect((await drain(await drive().downloadStream('f', { start: 0, end: 5000 }))).equals(data)).toBe(true);
    expect((await drain(await drive().downloadStream('f', { start: 4000, end: 5000 }))).equals(data.subarray(4000))).toBe(true);
    expect(await drain(await drive().downloadStream('f', { start: 0, end: 0 }))).toHaveLength(0);
  });

  it('never continues a file from the wrong place, and calls a missing file missing', async () => {
    vi.stubGlobal('fetch', async () => new Response(data, { status: 200 }));
    await expect(drive().downloadStream('f', { start: 10, end: 5000 })).rejects.toMatchObject({ code: 'server' });
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
    await expect(drive().downloadStream('f', { start: 0, end: 5000 })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a connection lost half way is a network error', async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(10));
      },
      pull(c) {
        c.error(new TypeError('terminated'));
      },
    });
    vi.stubGlobal('fetch', async () => new Response(body, { status: 206 }));
    const s = await drive().downloadStream('f', { start: 0, end: 5000 });
    await expect(drain(s)).rejects.toMatchObject({ code: 'network' });
  });

  it('marks Google documents, and knows which folders have folders inside', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(
        decodeURIComponent(url).includes('fields=nextPageToken,files(parents)')
          ? { files: [{ parents: ['x'] }] }
          : { files: [{ id: '1', name: 'Doc', mimeType: 'application/vnd.google-apps.document' }, { id: '2', name: 'a.pdf', mimeType: 'application/pdf', size: '3' }] },
      ),
    );
    const files = await drive().listFiles('f');
    expect(files.map((f) => !!f.unavailable)).toEqual([true, false]);
    expect([...(await drive().withSubfolders(['x', 'y']))]).toEqual(['x']);
  });
});
