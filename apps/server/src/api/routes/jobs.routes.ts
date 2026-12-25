import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppContext } from '../server.js';
import { jobFiles, jobs, providerAccounts } from '../../db/schema.js';
import { transferOptionsSchema } from '../../engine/options.js';
import { cloudflarePair, RUN_CHOICES, TransferServers } from '../../services/transfer-servers.service.js';
import { routeCards, type RouteCard } from '../../services/route-view.js';
import { SPLIT, SPLIT_ROUTES } from '../../engine/route-bands.js';
import { runSegments, type JobMark, type MinuteBucket, type StopKind } from '../../services/run-segments.js';

const SPLIT_ROUTE_NAMES: readonly string[] = SPLIT_ROUTES;
const ENDED_STATES: readonly string[] = ['completed', 'failed', 'cancelled'];
/** Files this small still get into Drive while Google refuses the rest. */
const TINY_BYTES = 1_000_000;

/** Google has stopped taking uploads into a Drive account (its daily cap). */
export interface CapInfo {
  since: string;
  liftsAround: string;
  nextTry: string | null;
  /** What went into the account in the 24 hours before it stopped. */
  bytes: number;
  transfers: { name: string; bytes: number }[];
}

const selectionEntry = z.object({
  nodeId: z.string(),
  path: z.string(),
  isFolder: z.boolean(),
});

const createJobBody = z.object({
  name: z.string().min(1),
  sourceAccountId: z.string().uuid(),
  destAccountId: z.string().uuid(),
  sourceSelection: z.array(selectionEntry).min(1),
  destFolderId: z.string().min(1),
  destFolderPath: z.string().optional(),
  mode: z.enum(['copy', 'mirror', 'incremental', 'update_only']).optional(),
  options: transferOptionsSchema.optional(),
  /** Left out: the one the user has chosen in the app. */
  server: z.enum(RUN_CHOICES).optional(),
});

const notFound = { statusCode: 404, error: 'NotFound', message: 'job not found' };

export function registerJobRoutes(app: FastifyInstance, ctx: AppContext): void {
  const servers = new TransferServers(ctx.db, ctx.engine.carriesTransfers, ctx.wake, ctx.cloudflare);

  /** A transfer was started or goes on: turn on what carries it. One split by size needs every route. */
  function wakeFor(server: string): void {
    if (server === 'auto' || server === 'google') ctx.wake.nudge('google');
    if (server === 'auto' || server === 'cloudflare') ctx.cloudflareRunner?.now();
  }

  async function ownJob(userId: string, id: string) {
    const rows = await ctx.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, id), eq(jobs.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  }

  app.post('/jobs', async (req, reply) => {
    const body = createJobBody.parse(req.body);
    const wanted = [...new Set([body.sourceAccountId, body.destAccountId])];
    const owned = await ctx.db
      .select({ id: providerAccounts.id, providerId: providerAccounts.providerId })
      .from(providerAccounts)
      .where(and(inArray(providerAccounts.id, wanted), eq(providerAccounts.userId, req.user.id)));
    if (owned.length !== wanted.length) {
      return reply.status(404).send({ statusCode: 404, error: 'NotFound', message: 'account not found' });
    }
    const choice = body.server ?? (await servers.selected(req.user.id));
    const kindOf = (id: string) => owned.find((o) => o.id === id)?.providerId;
    const placed = await servers.place(choice, { from: kindOf(body.sourceAccountId), to: kindOf(body.destAccountId) });
    if ('refused' in placed) return reply.status(409).send({ statusCode: 409, error: 'Conflict', message: placed.refused });
    const { server, planner } = placed;
    const id = await ctx.engine.createJob({ userId: req.user.id, ...body, server, planner });
    wakeFor(server);
    return reply.status(201).send({ id });
  });

  app.get('/jobs', async (req) => {
    const { offset } = z.object({ offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const rows = await ctx.db
      .select()
      .from(jobs)
      .where(eq(jobs.userId, req.user.id))
      .orderBy(desc(jobs.createdAt))
      .offset(offset)
      .limit(100);
    const waiting = await ctx.db
      .select({ jobId: jobFiles.jobId, n: sql<number>`count(*)::int` })
      .from(jobFiles)
      .where(and(inArray(jobFiles.jobId, rows.map((j) => j.id)), eq(jobFiles.conflict, true), eq(jobFiles.state, 'pending')))
      .groupBy(jobFiles.jobId);
    const conflicts = new Map(waiting.map((w) => [w.jobId, w.n]));
    const limits = await limitedUntil(rows.map((j) => j.destAccountId));
    const routes = await routesOf(rows.filter((j) => j.server === SPLIT), limits, req.user.role === 'super_admin');
    const caps = await capsOf(rows.filter((j) => !ENDED_STATES.includes(j.state)).map((j) => j.destAccountId), limits);
    return {
      jobs: rows.map((j) => ({
        ...jobSummary(j),
        ...ctx.engine.live(j.id),
        conflicts: conflicts.get(j.id) ?? 0,
        limitUntil: limits.get(j.destAccountId) ?? null,
        cap: ENDED_STATES.includes(j.state) ? null : (caps.get(j.destAccountId) ?? null),
        ...(routes.get(j.id) ?? {}),
      })),
    };
  });

  /** Of each transfer split by size: one card per route, from the files each route took. */
  async function routesOf(split: (typeof jobs.$inferSelect)[], limits: Map<string, string>, admin: boolean) {
    const out = new Map<string, { routes: RouteCard[]; cloudflareTakesPart: boolean }>();
    if (split.length === 0) return out;
    // What each provider bills this month: the owner's cost, so only the super admin sees it.
    const billing = admin ? ctx.billing.peek(SPLIT_ROUTES) : undefined;
    const cloudflareStoppedUntil = (await ctx.cloudflare.stopped())?.until ?? null;
    const ids = split.map((j) => j.id);
    const counts = await ctx.db
      .select({
        jobId: jobFiles.jobId,
        route: jobFiles.carriedBy,
        completedFiles: sql<number>`count(*) FILTER (WHERE ${jobFiles.state} = 'completed')::int`,
        failedFiles: sql<number>`count(*) FILTER (WHERE ${jobFiles.state} = 'failed')::int`,
        activeFiles: sql<number>`count(*) FILTER (WHERE ${jobFiles.state} IN ('downloading', 'uploading', 'verifying'))::int`,
        transferredBytes: sql<number>`COALESCE(sum(CASE WHEN ${jobFiles.state} = 'completed' THEN ${jobFiles.sizeBytes} ELSE ${jobFiles.committedOffset} END), 0)::float8`,
      })
      .from(jobFiles)
      .where(and(inArray(jobFiles.jobId, ids), isNotNull(jobFiles.carriedBy)))
      .groupBy(jobFiles.jobId, jobFiles.carriedBy);
    const accountIds = [...new Set(split.flatMap((j) => [j.sourceAccountId, j.destAccountId]))];
    const kinds = new Map(
      (await ctx.db.select({ id: providerAccounts.id, kind: providerAccounts.providerId }).from(providerAccounts).where(inArray(providerAccounts.id, accountIds))).map(
        (a) => [a.id, a.kind],
      ),
    );
    for (const j of split) {
      const cloudflareTakesPart = cloudflarePair({ from: kinds.get(j.sourceAccountId), to: kinds.get(j.destAccountId) });
      out.set(j.id, {
        cloudflareTakesPart,
        routes: routeCards({
          jobState: j.state,
          cloudflareTakesPart,
          counts: counts.filter((c) => c.jobId === j.id).map((c) => ({ ...c, route: c.route ?? '' })),
          live: ctx.engine.liveByRoute(j.id),
          limitUntil: limits.get(j.destAccountId) ?? null,
          cloudflareStoppedUntil,
          billing,
        }),
      });
    }
    return out;
  }

  /**
   * Google Drive accounts that Google has stopped taking uploads into (refused in the last three
   * hours, or marked at the limit): since when, how much went in during the 24 hours before, from
   * which transfers, when Google should lift it (about 24 hours after it began) and the next try.
   */
  async function capsOf(accountIds: string[], limits: Map<string, string>): Promise<Map<string, CapInfo>> {
    const ids = [...new Set(accountIds)];
    const out = new Map<string, CapInfo>();
    for (const acc of ids) {
      const refused = await ctx.db.execute(sql`
        SELECT max(l.ts) AS last FROM logs l JOIN jobs j ON j.id = l.job_id
        WHERE j.dest_account_id = ${acc} AND l.message LIKE 'Google refuses uploads%' AND l.ts > now() - interval '3 hours'
      `);
      const lastRefusal = refused.rows[0]?.last ? new Date(refused.rows[0].last as string) : null;
      if (!lastRefusal && !limits.has(acc)) continue;
      // The last real file through (tiny files still pass while Google refuses the rest).
      const through = await ctx.db.execute(sql`
        SELECT max(f.finished_at) AS at FROM job_files f JOIN jobs j ON j.id = f.job_id
        WHERE j.dest_account_id = ${acc} AND f.state = 'completed' AND f.size_bytes > ${TINY_BYTES}
      `);
      const lastThrough = through.rows[0]?.at ? new Date(through.rows[0].at as string) : null;
      if (!lastThrough) continue;
      const first = await ctx.db.execute(sql`
        SELECT min(l.ts) AS at FROM logs l JOIN jobs j ON j.id = l.job_id
        WHERE j.dest_account_id = ${acc} AND l.ts >= ${lastThrough.toISOString()}::timestamptz
          AND (l.message LIKE 'Google refuses uploads%' OR l.message LIKE 'no connection or quota used up%')
      `);
      const since = first.rows[0]?.at ? new Date(first.rows[0].at as string) : lastThrough;
      const by = await ctx.db.execute(sql`
        SELECT j.name, sum(f.size_bytes)::bigint AS bytes FROM job_files f JOIN jobs j ON j.id = f.job_id
        WHERE j.dest_account_id = ${acc} AND f.state = 'completed'
          AND f.finished_at > ${lastThrough.toISOString()}::timestamptz - interval '24 hours'
          AND f.finished_at <= ${lastThrough.toISOString()}::timestamptz
        GROUP BY j.id, j.name ORDER BY 2 DESC
      `);
      const transfers = by.rows.map((r) => ({ name: r.name as string, bytes: Number(r.bytes) }));
      const marked = limits.get(acc);
      const nextTry = marked ?? (lastRefusal ? new Date(lastRefusal.getTime() + 60 * 60_000).toISOString() : null);
      out.set(acc, {
        since: since.toISOString(),
        liftsAround: new Date(since.getTime() + 24 * 3600_000).toISOString(),
        nextTry,
        bytes: transfers.reduce((n, t) => n + t.bytes, 0),
        transfers,
      });
    }
    return out;
  }

  /**
   * Destination accounts at their daily upload limit (the app's count, or Google refusing
   * uploads), with the time their transfers try again.
   */
  async function limitedUntil(accountIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(accountIds)];
    if (ids.length === 0) return new Map();
    const rows = await ctx.db
      .select({ id: providerAccounts.id, at: providerAccounts.uploaded24hResetAt })
      .from(providerAccounts)
      .where(
        and(
          inArray(providerAccounts.id, ids),
          sql`${providerAccounts.uploaded24h} >= ${ctx.config.engine.destDailyCapBytes}`,
          sql`${providerAccounts.uploaded24hResetAt} > now()`,
        ),
      );
    return new Map(rows.filter((r) => r.at).map((r) => [r.id, r.at!.toISOString()]));
  }

  app.get('/jobs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = await ownJob(req.user.id, id);
    if (!job) return reply.status(404).send(notFound);
    return { job: jobSummary(job) };
  });

  app.get('/jobs/:id/files', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await ownJob(req.user.id, id))) return reply.status(404).send(notFound);
    const rows = await ctx.db
      .select()
      .from(jobFiles)
      .where(eq(jobFiles.jobId, id))
      .orderBy(desc(jobFiles.conflict), jobFiles.sourcePath)
      .limit(2000);
    return {
      files: rows.map((f) => ({
        id: f.id,
        path: f.sourcePath,
        state: f.state,
        paused: f.paused,
        conflict: f.conflict && f.state === 'pending',
        size: f.sizeBytes,
        committedOffset: f.committedOffset,
        attempt: f.attempt,
        verified: f.verified,
        error: f.error,
        startedAt: f.startedAt,
        finishedAt: f.finishedAt,
      })),
    };
  });

  // The runs of a transfer, per route: each stretch from a start or resume to the next stop.
  app.get('/jobs/:id/runs', async (req, reply) => {
    const { id } = req.params as { id: string };
    const job = await ownJob(req.user.id, id);
    if (!job) return reply.status(404).send(notFound);
    const fallback = SPLIT_ROUTE_NAMES.includes(job.server) ? job.server : 'google';
    const minutes = await ctx.db.execute(sql`
      SELECT COALESCE(carried_by, ${fallback}) AS route, date_trunc('minute', finished_at) AS minute,
             count(*)::int AS files, COALESCE(sum(size_bytes), 0)::bigint AS bytes,
             min(started_at) AS first_start, min(finished_at) AS first_finish, max(finished_at) AS last_finish
      FROM job_files
      WHERE job_id = ${id} AND state = 'completed' AND finished_at IS NOT NULL
      GROUP BY 1, 2 ORDER BY 1, 2
    `);
    const evs = await ctx.db.execute(sql`
      SELECT type, created_at, payload->>'resumesAt' AS until FROM events
      WHERE type IN ('JobPaused', 'JobResumed', 'JobCancelled', 'ProviderQuotaHit') AND payload->>'jobId' = ${id}
    `);
    const limits = await ctx.db.execute(sql`
      SELECT ts, data->>'triesAgainAt' AS until FROM logs
      WHERE job_id = ${id} AND message LIKE 'Google refuses uploads%'
    `);
    const kinds: Record<string, StopKind> = { JobPaused: 'paused', JobResumed: 'resumed', JobCancelled: 'cancelled', ProviderQuotaHit: 'limit' };
    const at = (v: unknown) => new Date(v as string);
    const marks: JobMark[] = [
      ...evs.rows.map((r) => ({ kind: kinds[r.type as string]!, at: at(r.created_at), until: r.until ? at(r.until) : null })),
      ...limits.rows.map((r) => ({ kind: 'limit' as const, at: at(r.ts), until: r.until ? at(r.until) : null })),
    ];
    const buckets: MinuteBucket[] = minutes.rows.map((r) => ({
      route: r.route as string,
      minute: at(r.minute),
      files: Number(r.files),
      bytes: Number(r.bytes),
      firstStart: r.first_start ? at(r.first_start) : null,
      firstFinish: at(r.first_finish),
      lastFinish: at(r.last_finish),
    }));
    return {
      routes: runSegments({
        buckets,
        marks,
        jobStartedAt: job.startedAt,
        jobActive: !['completed', 'failed', 'cancelled'].includes(job.state),
        now: new Date(),
      }),
    };
  });

  // Files that already exist, in a job set to "ask me": one of them, or all that wait.
  app.post('/jobs/:id/conflicts', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ action: z.enum(['skip', 'replace', 'rename']), fileId: z.string().uuid().optional() }).parse(req.body);
    if (!(await ownJob(req.user.id, id))) return reply.status(404).send(notFound);
    return { resolved: await ctx.engine.resolveConflicts(id, body.action, body.fileId) };
  });

  // Job-level (global) controls.
  for (const action of ['pause', 'resume', 'cancel', 'retry'] as const) {
    app.post(`/jobs/:id/${action}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const job = await ownJob(req.user.id, id);
      if (!job) return reply.status(404).send(notFound);
      await ctx.engine[action](id);
      if (action === 'resume' || action === 'retry') {
        wakeFor(job.server);
      }
      return { ok: true };
    });
  }

  // Per-file (selective) controls.
  const fileActions = { pause: 'pauseFile', resume: 'resumeFile', cancel: 'cancelFile' } as const;
  for (const [action, method] of Object.entries(fileActions)) {
    app.post(`/jobs/:id/files/:fileId/${action}`, async (req, reply) => {
      const { id, fileId } = req.params as { id: string; fileId: string };
      const job = await ownJob(req.user.id, id);
      const file = job
        ? await ctx.db
            .select({ id: jobFiles.id })
            .from(jobFiles)
            .where(and(eq(jobFiles.id, fileId), eq(jobFiles.jobId, id)))
            .limit(1)
        : [];
      if (!file[0]) return reply.status(404).send(notFound);
      await ctx.engine[method as (typeof fileActions)[keyof typeof fileActions]](fileId);
      if (action === 'resume') {
        wakeFor(job!.server);
      }
      return { ok: true };
    });
  }
}

const perSecond = (bytes: number, ms: number) => (bytes > 0 && ms > 0 ? Math.round((bytes * 1000) / ms) : null);

function jobSummary(j: typeof jobs.$inferSelect) {
  return {
    id: j.id,
    name: j.name,
    server: j.server,
    sourceAccountId: j.sourceAccountId,
    destAccountId: j.destAccountId,
    destFolderPath: j.destFolderPath,
    state: j.state,
    mode: j.mode,
    totalFiles: j.totalFiles,
    totalBytes: j.totalBytes,
    transferredBytes: j.transferredBytes,
    downloadBps: perSecond(j.downloadedBytes, j.downloadMs),
    uploadBps: perSecond(j.uploadedBytes, j.uploadMs),
    completedFiles: j.completedFiles,
    failedFiles: j.failedFiles,
    skippedFiles: j.skippedFiles,
    createdAt: j.createdAt,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    error: j.error,
  };
}
