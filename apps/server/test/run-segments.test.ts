import { describe, expect, it } from 'vitest';
import { runSegments, type MinuteBucket } from '../src/services/run-segments.js';

const T0 = Date.parse('2026-12-22T00:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000);

/** One file of `mb` MB finishing at minute `min`, started a minute before. */
function b(route: string, min: number, mb = 100, files = 1): MinuteBucket {
  return { route, minute: at(min), files, bytes: mb * 1_000_000, firstStart: at(min - 1), firstFinish: at(min), lastFinish: at(min) };
}

describe('run segments', () => {
  it('splits at a daily limit and starts again when it resets', () => {
    const buckets = [b('google', 1), b('google', 2), b('google', 3), b('google', 70), b('google', 71)];
    const [g] = runSegments({
      buckets,
      marks: [{ kind: 'limit', at: at(5), until: at(68) }],
      jobStartedAt: at(0),
      jobActive: true,
      now: at(200),
    });
    expect(g!.runs).toHaveLength(2);
    expect(g!.runs[0]).toMatchObject({ files: 3, bytes: 300_000_000, startReason: 'Started', endReason: 'Daily limit' });
    expect(g!.runs[0]!.startedAt).toBe(at(0).toISOString());
    expect(g!.runs[1]).toMatchObject({ files: 2, startReason: 'After the daily limit', endReason: 'Stopped' });
    expect(g!.runs[1]!.startedAt).toBe(at(68).toISOString());
    expect(g!.runs[1]!.seconds).toBe(3 * 60);
  });

  it('a daily limit noted long after the last file still ends that run; the next starts at the last retry', () => {
    const [g] = runSegments({
      buckets: [b('google', 1), b('google', 2), b('google', 300, 1)],
      marks: [
        { kind: 'limit', at: at(166), until: at(235) },
        { kind: 'limit', at: at(236), until: at(299) },
        { kind: 'limit', at: at(306), until: at(375) },
      ],
      jobStartedAt: at(0),
      jobActive: true,
      now: at(400),
    });
    expect(g!.runs.map((r) => [r.startReason, r.endReason])).toEqual([
      ['Started', 'Daily limit'],
      ['After the daily limit', 'Daily limit'],
    ]);
    expect(g!.runs[1]!.startedAt).toBe(at(299).toISOString());
  });

  it('a pause and resume make two runs; the last one is running', () => {
    const [g] = runSegments({
      buckets: [b('oracle', 1), b('oracle', 2), b('oracle', 10), b('oracle', 11)],
      marks: [
        { kind: 'paused', at: at(3) },
        { kind: 'resumed', at: at(9) },
      ],
      jobStartedAt: at(0),
      jobActive: true,
      now: at(12),
    });
    expect(g!.runs.map((r) => [r.startReason, r.endReason])).toEqual([
      ['Started', 'Paused'],
      ['Resumed', 'Running'],
    ]);
    expect(g!.runs[1]!.startedAt).toBe(at(9).toISOString());
    expect(g!.runs[1]!.endedAt).toBe(at(12).toISOString());
  });

  it('a quiet spell of over 15 minutes starts a new run; short gaps do not', () => {
    const [g] = runSegments({
      buckets: [b('google', 1), b('google', 12), b('google', 40)],
      marks: [],
      jobStartedAt: at(0),
      jobActive: false,
      now: at(100),
    });
    expect(g!.runs.map((r) => [r.files, r.startReason, r.endReason])).toEqual([
      [2, 'Started', 'Stopped'],
      [1, 'Went on', 'Finished'],
    ]);
  });

  it('one entry per route, Google first, with totals and rate', () => {
    const routes = runSegments({
      buckets: [b('cloudflare', 1, 4, 10), b('google', 1, 600), b('oracle', 1, 50), b('google', 2, 600)],
      marks: [],
      jobStartedAt: at(0),
      jobActive: false,
      now: at(10),
    });
    expect(routes.map((r) => r.route)).toEqual(['google', 'oracle', 'cloudflare']);
    expect(routes[0]).toMatchObject({ label: 'Google Cloud', files: 2, bytes: 1_200_000_000, seconds: 120, bps: 10_000_000 });
    expect(routes[2]!.files).toBe(10);
  });

  it('an old first start (a file put back in line) does not stretch a later run', () => {
    const late: MinuteBucket = { ...b('google', 70), firstStart: at(2) };
    const [g] = runSegments({
      buckets: [b('google', 1), b('google', 2), late],
      marks: [],
      jobStartedAt: at(0),
      jobActive: false,
      now: at(100),
    });
    expect(g!.runs[1]!.startedAt).toBe(at(70).toISOString());
  });
});
