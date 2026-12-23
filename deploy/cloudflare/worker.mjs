// Cloudflare Worker for Cloud Copy's Cloudflare route: MEGA to Google Drive, one piece of
// a file per request (POST /chunk, bearer secret). The app plans, checks and records
// everything; only the bytes pass here. Deploy from this folder (see README.md).
import { ChunkError, handleChunk, secretMatches } from './core.mjs';

const VERSION = '1.0.0';

// FixedLengthStream gives the PUT a real Content-Length, which Drive's upload needs.
function makeBody(readable, length) {
  // eslint-disable-next-line no-undef
  const fixed = new FixedLengthStream(length);
  readable.pipeTo(fixed.writable).catch(() => {}); // surfaced by the PUT failing
  return { body: fixed.readable };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!secretMatches(request.headers.get('authorization') || '', env.TRANSFER_SECRET || '')) {
      return new Response('unauthorized', { status: 401 });
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, engine: 'cloudcopy-worker', version: VERSION, colo: request.cf?.colo ?? null });
    }
    if (request.method !== 'POST' || url.pathname !== '/chunk') return new Response('not found', { status: 404 });
    let job;
    try {
      job = await request.json();
    } catch {
      return new Response('bad json', { status: 400 });
    }
    try {
      const reply = await handleChunk(job, { fetch: (u, init) => fetch(u, init), subtle: crypto.subtle, makeBody });
      return Response.json({ ok: true, ...reply });
    } catch (err) {
      const e = err instanceof ChunkError ? err : new ChunkError('unknown', err?.message ?? String(err));
      return Response.json({ ok: false, code: e.code, message: e.message, retryAfterMs: e.retryAfterMs ?? null });
    }
  },
};
