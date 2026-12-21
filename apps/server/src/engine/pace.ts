/**
 * Hands out values ahead: while the caller works on one, up to `depth` more are already
 * being fetched. Never more than `depth` wait, so memory use stays bounded.
 *
 * Far sources need more than one: when the download stops each time the upload is slower,
 * its connections sit idle, and after a pause the network starts them slowly again.
 */
export async function* readAhead<T>(source: AsyncIterator<T>, depth = 1): AsyncGenerator<T> {
  const fetch = () => {
    const p = source.next();
    p.catch(() => {}); // reported when its turn comes
    return p;
  };
  const queue = [fetch()];
  for (;;) {
    const r = await queue.shift()!;
    if (r.done) return;
    while (queue.length < Math.max(1, depth)) queue.push(fetch());
    yield r.value;
  }
}

export interface Leg {
  bytes: number;
  ms: number;
}

/**
 * Bytes moved, and the time during which at least one file was moving them. Files that
 * run side by side count that time once, and time spent waiting for the other side does
 * not count, so bytes / ms is the average speed of this direction alone.
 */
export class LegClock {
  private busy = 0;
  private since = 0;
  private total: Leg = { bytes: 0, ms: 0 };

  constructor(private readonly now: () => number = Date.now) {}

  async run<T>(work: () => Promise<T>, bytes: (result: T) => number): Promise<T> {
    if (this.busy++ === 0) this.since = this.now();
    try {
      const result = await work();
      this.total.bytes += bytes(result);
      return result;
    } finally {
      this.credit();
      this.busy--;
    }
  }

  /** What was added since the last call. */
  take(): Leg {
    if (this.busy > 0) this.credit();
    const t = this.total;
    this.total = { bytes: 0, ms: 0 };
    return t;
  }

  private credit(): void {
    const now = this.now();
    this.total.ms += now - this.since;
    this.since = now;
  }
}

/** The same values, with the waiting for each one timed. */
export async function* timed<T extends { length: number }>(source: AsyncIterator<T>, clock: LegClock): AsyncGenerator<T> {
  for (;;) {
    const r = await clock.run(
      () => source.next(),
      (x) => (x.done ? 0 : x.value.length),
    );
    if (r.done) return;
    yield r.value;
  }
}
