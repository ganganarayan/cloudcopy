import { createHash } from 'node:crypto';
import { ProviderError, type RawSource } from '@cloudcopy/provider-sdk';
import { decryptAt } from './pipe.worker.js';

/**
 * Small files spend their time waiting on requests, not moving bytes. They take a
 * shorter way (one download, one upload, one database write) and many run at once.
 */
export const QUICK = {
  /** Files up to this size take the short way. */
  maxBytes: 4 * 1024 * 1024,
  /** Files up to this size may also use the extra small-file places. */
  laneMaxBytes: 2 * 1024 * 1024,
  /** Extra places for small files, besides the places set in Settings. At most 96 MB held. */
  laneFiles: 48,
  /** Files claimed from the database in one go. */
  claimBatch: 16,
  /** No data for this long: the download is given up and tried again. */
  stallMs: 60_000,
};

/** What a failed fetch says about why, e.g. ECONNRESET or a DNS failure. */
export function failure(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  const detail = e?.cause?.code ?? e?.cause?.message ?? '';
  return `${e?.message ?? String(err)} ${detail}`.trim();
}

/** A whole small MEGA file in one request, decrypted, with its MD5. */
export async function fetchWhole(raw: RawSource, size: number, signal?: AbortSignal): Promise<{ body: Buffer; md5: string }> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, QUICK.stallMs);
  try {
    let res: Response;
    try {
      res = await fetch(`${raw.url}/0-${size - 1}`, { signal: ac.signal });
    } catch (err) {
      throw new ProviderError('network', `Download connection failed: ${failure(err)}`, { cause: err });
    }
    if (res.status === 509) {
      const left = Number(res.headers.get('x-mega-time-left') ?? 0);
      await res.body?.cancel().catch(() => {});
      throw new ProviderError('quota_exceeded', `Source bandwidth limit reached, ${left} seconds until it resets`, {
        retryAfterMs: left * 1000 || undefined,
      });
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      // An expired address answers 403 or 404: the next try asks for a fresh one.
      throw new ProviderError(res.status >= 500 ? 'server' : 'network', `Source returned ${res.status}`);
    }
    let data: ArrayBuffer;
    try {
      data = await res.arrayBuffer();
    } catch (err) {
      throw new ProviderError('network', ac.signal.aborted ? 'Download stalled: no data received' : `Download broke off: ${failure(err)}`, { cause: err });
    }
    if (data.byteLength !== size) throw new ProviderError('network', `Download ended early: ${data.byteLength} of ${size} bytes`);
    const body = decryptAt(raw.key, raw.nonce, 0, new Uint8Array(data));
    return { body, md5: createHash('md5').update(body).digest('hex') };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
