import { describe, expect, it } from 'vitest';
import { LegClock, readAhead } from '../src/engine/pace.js';

const tick = () => new Promise((r) => setTimeout(r, 1));

describe('reading ahead', () => {
  it('fetches the next value while the caller works, and never more than one', async () => {
    let asked = 0;
    async function* source() {
      for (let i = 0; i < 5; i++) {
        asked++;
        await tick();
        yield i;
      }
    }
    const got: number[] = [];
    for await (const v of readAhead(source())) {
      await new Promise((r) => setTimeout(r, 15));
      expect(asked).toBe(Math.min(5, v + 2));
      got.push(v);
    }
    expect(got).toEqual([0, 1, 2, 3, 4]);
  });

  it('fetches up to depth values ahead, in order', async () => {
    let asked = 0;
    async function* source() {
      for (let i = 0; i < 8; i++) {
        asked++;
        yield i;
      }
    }
    const got: number[] = [];
    for await (const v of readAhead(source(), 3)) {
      await new Promise((r) => setTimeout(r, 15));
      expect(asked).toBe(Math.min(8, v + 4));
      got.push(v);
    }
    expect(got).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('hands out what arrived before an error, then the error', async () => {
    async function* source() {
      yield 1;
      yield 2;
      throw new Error('lost');
    }
    const got: number[] = [];
    await expect(
      (async () => {
        for await (const v of readAhead(source())) {
          await tick();
          got.push(v);
        }
      })(),
    ).rejects.toThrow('lost');
    expect(got).toEqual([1, 2]);
  });
});

describe('average speed of one direction', () => {
  it('counts files side by side once, and leaves out idle time', async () => {
    let now = 0;
    const clock = new LegClock(() => now);
    const open: (() => void)[] = [];
    const work = () => clock.run(() => new Promise<void>((r) => open.push(r)), () => 100);
    const a = work(); // 0 to 10
    now = 5;
    const b = work(); // 5 to 20
    now = 10;
    open[0]!();
    await a;
    now = 15;
    expect(clock.take()).toEqual({ bytes: 100, ms: 15 });
    now = 20;
    open[1]!();
    await b;
    now = 1000; // nothing was moving
    const c = work();
    now = 1010;
    open[2]!();
    await c;
    expect(clock.take()).toEqual({ bytes: 200, ms: 15 });
    expect(clock.take()).toEqual({ bytes: 0, ms: 0 });
  });
});
