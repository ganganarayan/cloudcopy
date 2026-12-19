/**
 * MEGA file fingerprints (node attribute `c`), which is where MEGA keeps a file's own
 * modified time. Layout, as in the MEGA SDK: base64url( crc[16] | n | n bytes of mtime ).
 * The crc covers the whole file up to 8 KiB, and 128 small samples of a larger one, so it
 * can be built while the file streams past.
 */
const CRC_BYTES = 16;
const FULL_MAX = 8192;
const BLOCK = 64;
const LANES = 4;
const BLOCKS_PER_LANE = FULL_MAX / (BLOCK * LANES);

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(parts: Buffer[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (const b of p) c = TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class Fingerprint {
  /** Parts of the file the crc needs, in order. */
  private readonly samples: { at: number; buf: Buffer }[] = [];

  constructor(private readonly size: number) {
    if (size <= FULL_MAX) {
      this.samples.push({ at: 0, buf: Buffer.alloc(size) });
      return;
    }
    const n = LANES * BLOCKS_PER_LANE;
    for (let i = 0; i < n; i++) {
      this.samples.push({ at: Math.floor(((size - BLOCK) * i) / (n - 1)), buf: Buffer.alloc(BLOCK) });
    }
  }

  add(chunk: Buffer, offset: number): void {
    for (const s of this.samples) {
      const from = Math.max(s.at, offset);
      const to = Math.min(s.at + s.buf.length, offset + chunk.length);
      if (from < to) chunk.copy(s.buf, from - s.at, from - offset, to - offset);
    }
  }

  serialize(modified: Date): string {
    const crc = Buffer.alloc(CRC_BYTES);
    if (this.size <= CRC_BYTES) {
      this.samples[0]!.buf.copy(crc);
    } else {
      for (let lane = 0; lane < LANES; lane++) {
        const parts =
          this.size <= FULL_MAX
            ? [this.samples[0]!.buf.subarray(Math.floor((lane * this.size) / LANES), Math.floor(((lane + 1) * this.size) / LANES))]
            : this.samples.slice(lane * BLOCKS_PER_LANE, (lane + 1) * BLOCKS_PER_LANE).map((s) => s.buf);
        crc.writeUInt32BE(crc32(parts), lane * 4);
      }
    }
    const time: number[] = [];
    for (let t = Math.max(0, Math.floor(modified.getTime() / 1000)); t > 0; t = Math.floor(t / 256)) time.push(t % 256);
    return Buffer.concat([crc, Buffer.from([time.length, ...time])]).toString('base64url');
  }
}
