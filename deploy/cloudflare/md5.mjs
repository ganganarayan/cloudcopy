// MD5 that can stop between requests and go on in the next one. Web Crypto has no MD5,
// and the hash of a file must cover every piece of it, piece after piece, each in its own
// request to the Worker. So the state (four words and the byte count) travels with the
// piece: { h: [a, b, c, d], n: bytes so far }. Between pieces n is a multiple of 64.
// Plain JavaScript, no Node APIs: it runs in the Worker and in the app's tests.

const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const K = new Int32Array(64);
for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0;
const G = new Uint8Array(64);
for (let i = 0; i < 64; i++) G[i] = i < 16 ? i : i < 32 ? (5 * i + 1) % 16 : i < 48 ? (3 * i + 5) % 16 : (7 * i) % 16;

export function md5Start() {
  return { h: [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476], n: 0 };
}

const M = new Int32Array(16);

/** Hash whole 64-byte blocks of `data` (its length must be a multiple of 64) into h. */
function blocks(h, data) {
  let a0 = h[0], b0 = h[1], c0 = h[2], d0 = h[3];
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let at = 0; at < data.byteLength; at += 64) {
    for (let j = 0; j < 16; j++) M[j] = dv.getInt32(at + j * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      if (i < 16) f = (b & c) | (~b & d);
      else if (i < 32) f = (d & b) | (~d & c);
      else if (i < 48) f = b ^ c ^ d;
      else f = c ^ (b | ~d);
      f = (f + a + K[i] + M[G[i]]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((f << S[i]) | (f >>> (32 - S[i])))) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  h[0] = a0; h[1] = b0; h[2] = c0; h[3] = d0;
}

/**
 * Hashes a stream of pieces of any size. `state` is md5Start() or one that came back from
 * an earlier request; it is copied, not changed.
 */
export class Md5 {
  constructor(state) {
    this.h = [...state.h];
    this.n = state.n;
    this.tail = new Uint8Array(64);
    this.tailLen = 0;
  }

  update(data) {
    let at = 0;
    this.n += data.byteLength;
    if (this.tailLen > 0) {
      const take = Math.min(64 - this.tailLen, data.byteLength);
      this.tail.set(data.subarray(0, take), this.tailLen);
      this.tailLen += take;
      at = take;
      if (this.tailLen < 64) return;
      blocks(this.h, this.tail);
      this.tailLen = 0;
    }
    const whole = (data.byteLength - at) & ~63;
    if (whole > 0) blocks(this.h, data.subarray(at, at + whole));
    at += whole;
    if (at < data.byteLength) {
      this.tail.set(data.subarray(at), 0);
      this.tailLen = data.byteLength - at;
    }
  }

  /** The state for the next piece, or null when this piece did not end on a 64-byte block. */
  state() {
    return this.tailLen === 0 ? { h: [...this.h], n: this.n } : null;
  }

  /** The digest in hex. Ends this hash. */
  hex() {
    const bits = this.n * 8;
    const pad = new Uint8Array(((this.tailLen + 8) >> 6) * 64 + 64 - this.tailLen);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(pad.length - 8, bits >>> 0, true);
    dv.setUint32(pad.length - 4, Math.floor(bits / 2 ** 32), true);
    const n = this.n;
    this.update(pad);
    this.n = n;
    let out = '';
    for (const w of this.h) for (let i = 0; i < 4; i++) out += ((w >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    return out;
  }
}
