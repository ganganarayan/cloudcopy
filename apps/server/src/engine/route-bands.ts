import { sql, type SQL } from 'drizzle-orm';

/**
 * "Google, Oracle and Cloudflare, by file size": one transfer carried by every route at once, each taking the
 * files of its own size band. Cloudflare takes part only in MEGA to Google Drive transfers;
 * for any other pair Google and Oracle split the files between them. Hostinger takes no part:
 * it carries only the transfers that were given to it alone.
 */
export const SPLIT = 'auto' as const;
export const SPLIT_ROUTES = ['cloudflare', 'oracle', 'google'] as const;
export type SplitRoute = (typeof SPLIT_ROUTES)[number];
export const isSplitRoute = (route: string | null): route is SplitRoute => (SPLIT_ROUTES as readonly (string | null)[]).includes(route);

const MB = 1024 * 1024;
export interface RouteBands {
  /** Up to this many bytes: Cloudflare. */
  smallBytes: number;
  /** Over this many bytes: Google. In between: Oracle. */
  bigBytes: number;
}
export const DEFAULT_BANDS: RouteBands = { smallBytes: 16 * MB, bigBytes: 500 * MB };
export const bandsFromMb = (smallMb: number, bigMb: number): RouteBands => ({ smallBytes: Math.round(smallMb * MB), bigBytes: Math.round(bigMb * MB) });
export const bandsToMb = (b: RouteBands) => ({ smallMb: b.smallBytes / MB, bigMb: b.bigBytes / MB });

/** The sizes a route takes first: over `above` bytes and at most `atMost` bytes (null: no bound). */
export function bandOf(route: SplitRoute, bands: RouteBands, cloudflareTakesPart: boolean): { above: number | null; atMost: number | null } {
  if (route === 'cloudflare') return { above: null, atMost: bands.smallBytes };
  if (route === 'google') return { above: bands.bigBytes, atMost: null };
  return { above: cloudflareTakesPart ? bands.smallBytes : null, atMost: bands.bigBytes };
}

/**
 * How far a file is from a route's band, for when the band has nothing left: the lower,
 * the sooner the route takes it. Google takes the largest first, Cloudflare the smallest,
 * Oracle what is nearest its band. The same order as nearSql, for the tests and the docs.
 */
export function nearness(route: SplitRoute, size: number, bands: RouteBands, cloudflareTakesPart: boolean): number {
  if (route === 'google') return -size;
  if (route === 'cloudflare') return size;
  if (size > bands.bigBytes) return size - bands.bigBytes;
  if (cloudflareTakesPart && size <= bands.smallBytes) return bands.smallBytes - size;
  return 0;
}

/** Whether a route takes this file first. */
export function inBand(route: SplitRoute, size: number, bands: RouteBands, cloudflareTakesPart: boolean): boolean {
  const b = bandOf(route, bands, cloudflareTakesPart);
  return (b.above === null || size > b.above) && (b.atMost === null || size <= b.atMost);
}

/**
 * The band as an SQL condition on a file's size, for a split transfer only: `split` and
 * `cf` are SQL booleans (the transfer is split by size; Cloudflare takes part in it).
 */
export function bandSql(route: SplitRoute, bands: RouteBands, size: SQL, split: SQL, cf: SQL): SQL {
  const { smallBytes: small, bigBytes: big } = bands;
  if (route === 'cloudflare') return sql`AND (NOT ${split} OR ${size} <= ${small})`;
  if (route === 'google') return sql`AND (NOT ${split} OR ${size} > ${big})`;
  return sql`AND (NOT ${split} OR (${size} <= ${big} AND (NOT ${cf} OR ${size} > ${small})))`;
}

/** nearness() in SQL, to order a split transfer's files by once the route's own band is empty. */
export function nearSql(route: SplitRoute, bands: RouteBands, size: SQL, cf: SQL): SQL {
  if (route === 'google') return sql`${size} DESC`;
  if (route === 'cloudflare') return sql`${size} ASC`;
  const { smallBytes: small, bigBytes: big } = bands;
  return sql`CASE WHEN ${size} > ${big} THEN ${size} - ${big} WHEN ${cf} AND ${size} <= ${small} THEN ${small} - ${size} ELSE 0 END ASC`;
}
