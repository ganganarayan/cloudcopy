import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GDriveProvider } from '../src/providers/gdrive/gdrive.provider.js';
import { guardStream, toProviderError } from '../src/providers/mega/mega.provider.js';

async function drain(s: Readable): Promise<string> {
  let out = '';
  for await (const c of s) out += String(c);
  return out;
}

describe('MEGA download guard', () => {
  it('passes data through unchanged', async () => {
    expect(await drain(guardStream(() => Readable.from([Buffer.from('ab'), Buffer.from('cd')])))).toBe('abcd');
  });

  it('never passes on the error page megajs writes after an HTTP error', async () => {
    const src = new PassThrough();
    const s = guardStream(() => src);
    const got: string[] = [];
    const reading = (async () => {
      for await (const c of s) got.push(String(c));
    })();
    src.write('good');
    await new Promise((r) => setTimeout(r, 10));
    src.emit('error', new Error('Bandwidth limit reached: 60 seconds until it resets'));
    src.write('<html>509</html>');
    await expect(reading).rejects.toMatchObject({ code: 'quota_exceeded' });
    expect(got).toEqual(['good']);
  });

  it('gives up on a silent connection', async () => {
    await expect(drain(guardStream(() => new PassThrough(), 30))).rejects.toMatchObject({ code: 'network' });
  });

  it('sorts errors', () => {
    const code = (m: string, cause?: unknown) => toProviderError(Object.assign(new Error(m), { cause }), 'x').code;
    expect(code('fetch failed', { code: 'ECONNRESET' })).toBe('network');
    expect(code('terminated')).toBe('network');
    expect(code('MEGA returned a 503 status code')).toBe('server');
    expect(code('MEGA servers returned an invalid response, maybe caused by rate limit')).toBe('rate_limited');
    expect(code('ENOENT (-9): Object (typically, node or user) not found')).toBe('not_found');
    expect(code('ESID (-15): Invalid or expired user session, please relogin')).toBe('auth_invalid');
  });
});

describe('Drive connection errors', () => {
  afterEach(() => vi.unstubAllGlobals());
  const provider = (token: () => Promise<unknown>) => {
    const p = new GDriveProvider({ clientId: 'a', clientSecret: 'b', redirectUri: 'c' });
    (p as unknown as { client: unknown }).client = { getAccessToken: token };
    return p;
  };
  const session = { sessionUri: 'https://upload.example/s' };

  it('are retryable network errors', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })));
    const p = provider(() => Promise.resolve({ token: 't' }));
    for (const call of [
      () => p.createUpload({ name: 'a', parentId: 'f', size: 1 }),
      () => p.uploadChunk(session, Buffer.from('a'), 0, 1),
      () => p.probeUpload(session, 1),
      () => p.listFiles('f'),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'network', retryable: true });
    }
  });

  it('a token refresh without an answer is a network error, a refusal is not', async () => {
    await expect(provider(() => Promise.reject(new Error('ENOTFOUND'))).listFiles('f')).rejects.toMatchObject({ code: 'network' });
    await expect(
      provider(() => Promise.reject(Object.assign(new Error('invalid_grant'), { response: { status: 400 } }))).listFiles('f'),
    ).rejects.toMatchObject({ code: 'auth_expired' });
  });

  it('reports what Drive really holds after a chunk', async () => {
    const p = provider(() => Promise.resolve({ token: 't' }));
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 308, headers: { range: 'bytes=0-99' } })));
    expect(await p.uploadChunk(session, Buffer.alloc(200), 0, 1000)).toEqual({ done: false, committedOffset: 100 });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 308 })));
    expect(await p.uploadChunk(session, Buffer.alloc(200), 0, 1000)).toEqual({ done: false, committedOffset: 0 });
  });
});
