import { SERVER_LABELS } from './transfer-servers.service.js';

/**
 * The runs of one transfer, per route: each stretch in which files kept arriving, from a start or
 * resume to the next pause, daily limit, cancel or quiet spell. Built from what is already kept:
 * the finish time of every file, the route that carried it, and the job's events. So it also covers
 * transfers that ran before this view existed.
 */

/** Files a route finished in one minute of one transfer (from job_files, grouped). */
export interface MinuteBucket {
  route: string;
  /** Start of the minute. */
  minute: Date;
  files: number;
  bytes: number;
  /** Earliest started_at of these files. It may be old: a file put back in line keeps its first start. */
  firstStart: Date | null;
  firstFinish: Date;
  lastFinish: Date;
}

export type StopKind = 'paused' | 'resumed' | 'limit' | 'cancelled';

/** Something that happened to the transfer: a pause, resume, cancel or a daily limit. */
export interface JobMark {
  kind: StopKind;
  at: Date;
  /** For a daily limit: when it tries again. */
  until?: Date | null;
}

export type StartReason = 'Started' | 'Resumed' | 'After the daily limit' | 'Went on';
export type EndReason = 'Running' | 'Paused' | 'Daily limit' | 'Cancelled' | 'Finished' | 'Stopped';

export interface RunSegment {
  startedAt: string;
  endedAt: string;
  seconds: number;
  files: number;
  bytes: number;
  /** Bytes a second over the whole stretch. */
  bps: number;
  startReason: StartReason;
  endReason: EndReason;
}

export interface RouteRuns {
  route: string;
  label: string;
  files: number;
  bytes: number;
  seconds: number;
  bps: number;
  runs: RunSegment[];
}

/** No file finished on a route for this long: what came after is a new run. */
export const QUIET_MS = 15 * 60_000;
/** A pause, limit or cancel between two minutes this far apart also starts a new run. */
const MARK_GAP_MS = 3 * 60_000;
/** A daily limit is noted a little after the last file got through. */
const LIMIT_SLACK_MS = 10 * 60_000;
/** Files already on their way may still finish just after a pause or cancel. */
const STOP_SLACK_MS = 60_000;
/** The last run still counts as running if a file finished this recently. */
const LIVE_MS = 5 * 60_000;

const ROUTE_ORDER = ['hostinger', 'google', 'oracle', 'cloudflare'];

export interface SegmentInput {
  buckets: MinuteBucket[];
  marks: JobMark[];
  jobStartedAt: Date | null;
  /** The job is running or waiting (not finished, failed or cancelled). */
  jobActive: boolean;
  now: Date;
}

export function runSegments(input: SegmentInput): RouteRuns[] {
  const marks = [...input.marks].sort((a, b) => a.at.getTime() - b.at.getTime());
  const byRoute = new Map<string, MinuteBucket[]>();
  for (const b of input.buckets) {
    const list = byRoute.get(b.route) ?? [];
    list.push(b);
    byRoute.set(b.route, list);
  }
  const routes = [...byRoute.keys()].sort((a, b) => rank(a) - rank(b));
  return routes.map((route) => {
    const buckets = byRoute.get(route)!.sort((a, b) => a.minute.getTime() - b.minute.getTime());
    const runs = splitRuns(buckets, marks, input);
    const files = runs.reduce((n, r) => n + r.files, 0);
    const bytes = runs.reduce((n, r) => n + r.bytes, 0);
    const seconds = runs.reduce((n, r) => n + r.seconds, 0);
    return {
      route,
      label: SERVER_LABELS[route as keyof typeof SERVER_LABELS] ?? route,
      files,
      bytes,
      seconds,
      bps: seconds > 0 ? Math.round(bytes / seconds) : 0,
      runs,
    };
  });
}

function rank(route: string): number {
  const i = ROUTE_ORDER.indexOf(route);
  return i < 0 ? ROUTE_ORDER.length : i;
}

/** Marks strictly after `from` and up to `to`. */
const between = (marks: JobMark[], from: number, to: number) => marks.filter((m) => m.at.getTime() > from && m.at.getTime() <= to);

function splitRuns(buckets: MinuteBucket[], marks: JobMark[], input: SegmentInput): RunSegment[] {
  // Group the minutes into stretches.
  const groups: MinuteBucket[][] = [];
  for (const b of buckets) {
    const cur = groups[groups.length - 1];
    const prev = cur?.[cur.length - 1];
    if (!prev) {
      groups.push([b]);
      continue;
    }
    const gap = b.firstFinish.getTime() - prev.lastFinish.getTime();
    const stopped = between(marks, prev.lastFinish.getTime() - LIMIT_SLACK_MS, b.firstFinish.getTime()).some((m) => m.kind !== 'resumed');
    if (gap > QUIET_MS || (gap > MARK_GAP_MS && stopped)) groups.push([b]);
    else cur.push(b);
  }

  const runs: RunSegment[] = [];
  let prevEnd = input.jobStartedAt?.getTime() ?? 0;
  let prevEndReason: EndReason | null = null;
  let prevLimitUntil: number | null = null;
  groups.forEach((g, i) => {
    const first = g[0]!;
    const last = g[g.length - 1]!;
    const end = last.lastFinish.getTime();
    const next = groups[i + 1]?.[0]?.firstFinish.getTime() ?? Number.POSITIVE_INFINITY;

    // When it started, and why.
    const before = between(marks, prevEnd, first.firstFinish.getTime());
    const resumed = [...before].reverse().find((m) => m.kind === 'resumed');
    let startReason: StartReason;
    let start: number;
    if (i === 0) {
      startReason = 'Started';
      start = Math.max(prevEnd, first.firstStart?.getTime() ?? first.firstFinish.getTime());
    } else if (resumed) {
      startReason = 'Resumed';
      start = resumed.at.getTime();
    } else if (prevEndReason === 'Daily limit') {
      // From the last retry time before files got through again.
      startReason = 'After the daily limit';
      const lastLimit = [...before].reverse().find((m) => m.kind === 'limit');
      const until = lastLimit?.until?.getTime() ?? prevLimitUntil;
      start = until && until > prevEnd && until < first.firstFinish.getTime() ? until : first.firstFinish.getTime();
    } else {
      startReason = 'Went on';
      const s = first.firstStart?.getTime();
      start = s && s > prevEnd ? s : first.firstFinish.getTime();
    }
    start = Math.min(start, first.firstFinish.getTime());

    // How it ended.
    // A daily limit is noted a little after the last file got through; a pause or cancel just
    // around it. Never earlier than this run's own start.
    const upTo = Math.min(next, input.now.getTime());
    // The first of them after the run is what ended it, however long after it came.
    const stop = between(marks, Math.max(start, end - LIMIT_SLACK_MS), upTo).find(
      (m) => m.kind === 'limit' || (m.kind !== 'resumed' && m.at.getTime() >= end - STOP_SLACK_MS),
    );
    let endReason: EndReason;
    const lastRun = i === groups.length - 1;
    if (stop?.kind === 'cancelled') endReason = 'Cancelled';
    else if (stop?.kind === 'paused') endReason = 'Paused';
    else if (stop?.kind === 'limit') endReason = 'Daily limit';
    else if (lastRun && input.jobActive && input.now.getTime() - end < LIVE_MS) endReason = 'Running';
    else if (lastRun && !input.jobActive) endReason = 'Finished';
    else endReason = 'Stopped';
    const finish = endReason === 'Running' ? input.now.getTime() : end;

    const files = g.reduce((n, b) => n + b.files, 0);
    const bytes = g.reduce((n, b) => n + b.bytes, 0);
    const seconds = Math.max(1, Math.round((finish - start) / 1000));
    runs.push({
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(finish).toISOString(),
      seconds,
      files,
      bytes,
      bps: Math.round(bytes / seconds),
      startReason,
      endReason,
    });
    prevEnd = end;
    prevEndReason = endReason;
    prevLimitUntil = stop?.kind === 'limit' ? (stop.until?.getTime() ?? null) : null;
  });
  return runs;
}
