import { Readable } from 'node:stream';
import { ProviderError } from '@cloudcopy/provider-sdk';

/** Longest silence before a download is given up and resumed later. */
const STALL_MS = 120_000;

/**
 * Pass a download on with its errors translated, so the engine can tell a lost
 * connection from a real failure, and give up on a connection that has gone silent.
 */
export function guardDownload(
  open: () => Readable,
  translate: (err: unknown) => ProviderError,
  stallMs = STALL_MS,
): Readable {
  async function* read(): AsyncGenerator<Buffer> {
    let stream: Readable | undefined;
    let failed: unknown;
    try {
      stream = open();
      // On an HTTP error megajs emits 'error' and then still writes the error page into the
      // stream as if it were file data, so nothing may be passed on once an error was seen.
      // The listener also keeps a late error from ending the process.
      stream.on('error', (err) => {
        failed ??= err ?? new Error('unknown download error');
      });
      const it = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const next = it.next();
        next.catch(() => {});
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('network', 'Download: no data received, connection stalled')), stallMs);
        });
        const r = await Promise.race([next, stalled]).finally(() => clearTimeout(timer));
        if (failed) throw failed;
        if (r.done) return;
        yield Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value as Uint8Array);
      }
    } catch (err) {
      throw translate(err);
    } finally {
      stream?.destroy();
    }
  }
  return Readable.from(read(), { objectMode: true, highWaterMark: 1 });
}
