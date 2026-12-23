// One piece of a MEGA file to a Google Drive upload, in one request to the Worker.
// The app (Cloud Copy on Railway) sends the piece's place, the MEGA address and key and the
// Drive upload address; the bytes go from MEGA to Drive here and never reach the app.
//
// Plain JavaScript with Web APIs only (fetch, streams, Web Crypto), so it runs in the
// Worker and in the app's tests. See README.md.
import { Md5 } from './md5.mjs';

/** Cloudflare refuses an outgoing body over 100 MB, so a piece is at most this. */
export const MAX_PIECE = 64 * 1024 * 1024;
const PART = 4 * 1024 * 1024;
const CONNECTIONS = 6;
const STALL_MS = 120_000;

export class ChunkError extends Error {
  constructor(code, message, retryAfterMs) {
    super(message);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The AES-CTR counter block for a byte offset (a multiple of 16): the nonce, then offset / 16. */
export function counterAt(nonce, offset) {
  const iv = new Uint8Array(16);
  iv.set(nonce.subarray(0, 8), 0);
  new DataView(iv.buffer).setBigUint64(8, BigInt(Math.floor(offset / 16)), false);
  return iv;
}

/** Constant-time comparison of the bearer secret. */
export function secretMatches(header, secret) {
  if (!secret) return false;
  const want = `Bearer ${secret}`;
  if (header.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= header.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

/**
 * job: { url, key, nonce (base64), size, offset, length, skip, uploadUrl, md5: state | null,
 *        connections?, partBytes? }
 * Returns Drive's reply as it is ({ status, range, retryAfter, body }) and, when a hash
 * state was sent, the state after this piece (md5) or the digest at the end (md5Hex).
 *
 * env: { fetch, subtle, makeBody(readable, length) -> body for fetch }
 */
export async function handleChunk(job, env) {
  const { url, size, offset, length, uploadUrl } = job;
  const skip = Number(job.skip) || 0;
  if (!url || !uploadUrl || !(size > 0) || offset % 16 !== 0 || !(length > 0) || length > MAX_PIECE || offset + length > size) {
    throw new ChunkError('unknown', 'The piece asked for is not valid');
  }
  if (skip < 0 || skip >= length) throw new ChunkError('unknown', 'The bytes to skip are not valid');
  const partBytes = Math.min(Math.max(Number(job.partBytes) || PART, 1024 * 1024), 16 * 1024 * 1024) & ~15;
  const connections = Math.min(Math.max(Number(job.connections) || CONNECTIONS, 1), 16);

  const key = await env.subtle.importKey('raw', fromB64(job.key), { name: 'AES-CTR' }, false, ['decrypt']);
  const nonce = fromB64(job.nonce);
  const md5 = job.md5 ? new Md5(job.md5) : null;
  const abort = new AbortController();

  // The parts of the piece, fetched a few at a time ahead of the one being sent on.
  const parts = [];
  for (let at = 0; at < length; at += partBytes) parts.push({ from: offset + at, n: Math.min(partBytes, length - at) });
  const started = new Array(parts.length);
  let next = 0;
  const startUpTo = (i) => {
    while (next < parts.length && next <= i) {
      const p = parts[next];
      started[next] = fetchPart(env, url, p.from, p.n, abort.signal).then((data) => decrypt(env.subtle, key, nonce, p.from, data));
      started[next].catch(() => {}); // reported when its turn comes
      next++;
    }
  };

  const bodyLength = length - skip;
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const first = offset + skip;
  const put = env
    .fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-range': `bytes ${first}-${first + bodyLength - 1}/${size}` },
      ...env.makeBody(readable, bodyLength),
      signal: abort.signal,
    })
    .then(
      async (res) => ({ status: res.status, range: res.headers.get('range'), retryAfter: res.headers.get('retry-after'), body: await res.text().catch(() => '') }),
      (err) => {
        throw new ChunkError('network', `Upload connection failed: ${err?.message ?? err}`);
      },
    );
  put.catch(() => {});

  try {
    let toSkip = skip;
    for (let i = 0; i < parts.length; i++) {
      startUpTo(i + connections - 1);
      const data = await started[i];
      started[i] = undefined; // let it go once sent on
      md5?.update(data);
      if (toSkip >= data.byteLength) {
        toSkip -= data.byteLength;
        continue;
      }
      await writer.ready;
      await writer.write(toSkip > 0 ? data.subarray(toSkip) : data);
      toSkip = 0;
    }
    await writer.close();
  } catch (err) {
    abort.abort();
    writer.abort(err).catch(() => {});
    await put.catch(() => {});
    throw err instanceof ChunkError ? err : new ChunkError('network', err?.message ?? String(err));
  }

  const reply = await put;
  if (md5) {
    if (offset + length === size) reply.md5Hex = md5.hex();
    else reply.md5 = md5.state();
  }
  return reply;
}

async function decrypt(subtle, key, nonce, from, data) {
  const plain = await subtle.decrypt({ name: 'AES-CTR', counter: counterAt(nonce, from), length: 64 }, key, data);
  return new Uint8Array(plain);
}

/** One ranged read of the MEGA file, retried a few times. */
async function fetchPart(env, url, from, n, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchOnce(env, url, from, n, signal);
    } catch (err) {
      const e = err instanceof ChunkError ? err : new ChunkError('network', err?.message ?? String(err));
      if (signal.aborted || attempt >= 4 || !['network', 'server'].includes(e.code)) throw e;
    }
    await sleep(1000 * 2 ** (attempt - 1));
  }
}

async function fetchOnce(env, url, from, n, outer) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  outer.addEventListener('abort', stop, { once: true });
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(stop, STALL_MS);
  };
  try {
    arm();
    let res;
    try {
      res = await env.fetch(`${url}/${from}-${from + n - 1}`, { signal: ac.signal });
    } catch (err) {
      throw new ChunkError('network', `Download connection failed: ${err?.message ?? err}`);
    }
    if (res.status === 509) {
      const left = Number(res.headers.get('x-mega-time-left') ?? 0);
      await res.body?.cancel().catch(() => {});
      throw new ChunkError('quota_exceeded', `Source bandwidth limit reached, ${left} seconds until it resets`, left * 1000 || undefined);
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      throw new ChunkError(res.status >= 500 ? 'server' : 'network', `Source returned ${res.status}`);
    }
    if (!res.body) throw new ChunkError('network', 'Source sent no body');
    const buf = new Uint8Array(n);
    let pos = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm();
        if (pos + value.byteLength > n) throw new ChunkError('server', 'Source sent more than was asked for');
        buf.set(value, pos);
        pos += value.byteLength;
      }
    } catch (err) {
      if (err instanceof ChunkError) throw err;
      throw new ChunkError('network', ac.signal.aborted ? 'Download stalled: no data received' : `Download broke off: ${err?.message ?? err}`);
    }
    if (pos !== n) throw new ChunkError('network', `Download ended early: ${pos} of ${n} bytes`);
    return buf;
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}
