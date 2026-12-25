import { SPLIT_ROUTES, type SplitRoute } from '../engine/route-bands.js';
import { SERVER_LABELS } from './transfer-servers.service.js';
import type { RouteBill } from './billing.service.js';

/** What the files a route took of one transfer came to, from job_files grouped by carried_by. */
export interface RouteCount {
  route: string;
  completedFiles: number;
  failedFiles: number;
  activeFiles: number;
  /** Bytes in: the size of each finished file, and what is committed of the others. */
  transferredBytes: number;
}

export type RouteState = 'Running' | 'Daily limit' | 'Stopped today' | 'Paused' | 'Waiting' | 'Done' | 'Listing files';

/** One card under a transfer split by size: what one route carries of it. */
export interface RouteCard {
  route: SplitRoute;
  label: string;
  state: RouteState;
  speedBps: number;
  /** Averages of this route on this transfer since it started on it; null before any. */
  downloadBps: number | null;
  uploadBps: number | null;
  activeFiles: number;
  completedFiles: number;
  failedFiles: number;
  transferredBytes: number;
  /** Cloudflare only: at its own limit, when it goes on again (ISO). */
  stoppedUntil: string | null;
  /** This month's bill from the route's provider. Only for the super admin; null for others. */
  billing: RouteBill | null;
}

const ENDED = new Set(['completed', 'failed', 'cancelled']);
const UNPLANNED = new Set(['queued', 'preparing', 'scanning', 'planning']);

/**
 * The routes of a transfer split by size, each with its own figures. Cloudflare is left out
 * when it takes no part (any pair but MEGA to Google Drive). The destination's daily limit
 * is per account, so it holds every route alike.
 */
export function routeCards(input: {
  jobState: string;
  cloudflareTakesPart: boolean;
  counts: RouteCount[];
  live: Partial<Record<string, { speedBps: number; activeFiles: number; downloadBps?: number | null; uploadBps?: number | null }>>;
  limitUntil: string | null;
  /** Cloudflare refused at its own limit: when it goes on again. */
  cloudflareStoppedUntil?: string | null;
  billing?: Partial<Record<SplitRoute, RouteBill>>;
}): RouteCard[] {
  const routes = SPLIT_ROUTES.filter((r) => r !== 'cloudflare' || input.cloudflareTakesPart);
  // Google first: the order of the picker, big to small.
  return [...routes].reverse().map((route) => {
    const c = input.counts.find((x) => x.route === route);
    const live = input.live[route];
    const activeFiles = Math.max(live?.activeFiles ?? 0, 0);
    const stoppedUntil = route === 'cloudflare' ? (input.cloudflareStoppedUntil ?? null) : null;
    let state: RouteState;
    if (ENDED.has(input.jobState)) state = 'Done';
    else if (input.jobState === 'paused') state = 'Paused';
    else if (UNPLANNED.has(input.jobState)) state = 'Listing files';
    else if (activeFiles > 0) state = 'Running';
    else if (input.limitUntil) state = 'Daily limit';
    else if (stoppedUntil) state = 'Stopped today';
    else state = 'Waiting';
    return {
      route,
      label: SERVER_LABELS[route],
      state,
      speedBps: activeFiles > 0 ? (live?.speedBps ?? 0) : 0,
      downloadBps: live?.downloadBps ?? null,
      uploadBps: live?.uploadBps ?? null,
      activeFiles,
      completedFiles: c?.completedFiles ?? 0,
      failedFiles: c?.failedFiles ?? 0,
      transferredBytes: c?.transferredBytes ?? 0,
      stoppedUntil: state === 'Stopped today' ? stoppedUntil : null,
      billing: input.billing?.[route] ?? null,
    };
  });
}
