import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { and, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import pLimit from 'p-limit';
import { ProviderError, type ChunkResult, type CloudObject, type CloudProvider, type UploadSession } from '@cloudcopy/provider-sdk';
import type { JobMode, JobState } from '@cloudcopy/shared';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { jobFiles, jobFolders, jobs, providerAccounts, uploadSessions } from '../db/schema.js';
import type { LogService } from '../services/log.service.js';
import type { EventService } from '../services/event.service.js';
import type { Metrics } from '../observability/metrics.js';
import { ProviderRegistry, type AccountRow, type IProviderRegistry } from '../providers/registry.js';
import type { ProgressBus } from '../realtime/bus.js';
import type { Live, WorkSignal } from '../realtime/signals.js';
import type { RunChoice, TransferServer } from '../services/transfer-servers.service.js';
import { bandSql, isSplitRoute, nearSql, SPLIT } from './route-bands.js';
import { withRetry } from './retry.js';
import { scanSelection, type ScannedFile, type SelectionEntry } from './scan.js';
import { parseTransferOptions, type TransferOptions } from './options.js';
import { basename, filterReason, uniqueName } from './filter.js';
import { planFolder, type PlannedFile } from './conflicts.js';
import { DestFolders } from './folders.js';
import { LegClock, readAhead, timed } from './pace.js';
import { PipeClient, pipeAvailable } from './pipe.js';
import { CloudflarePipe } from './cloudflare-pipe.js';
import { CF_CPU_ERROR, CF_PIECE_FOR, cfChecksum, CloudflareLimitError, type CloudflareRoute } from '../services/cloudflare.service.js';
import { QUICK, fetchWhole } from './quick.js';

/** One chunk on its way: where it goes in the file, and how to send it from `skip` bytes in. */
interface Piece {
  offset: number;
  length: number;
  put(skip: number): Promise<ChunkResult>;
  release(): void;
}

async function* mapIter<A, B>(source: AsyncIterable<A>, fn: (a: A) => B): AsyncGenerator<B> {
  for await (const a of source) yield fn(a);
}

const MAX_FILE_ATTEMPTS = 5;
/** A destination that keeps losing its upload must not have the file sent to it forever. */
const MAX_RESTARTS = 10;
/** Speed is measured over this much time. */
const SPEED_WINDOW_MS = 30_000;
const POLL_INTERVAL_MS = 2000;
/** What a transfer server last said about its speed is shown for this long. */
const LIVE_MS = 10_000;
/** How often a transfer server looks for work that an interrupted database connection left half done. */
const TIDY_MS = 60_000;
const UNPLANNED: JobState[] = ['queued', 'preparing', 'scanning', 'planning'];
/** How often the average speeds are saved. */
const PACE_SAVE_MS = 5000;
const INSERT_BATCH = 1000;
/** Outages do not use up a file's attempts, up to this many waits (about 8 hours at the longest hold). */
const MAX_OUTAGE_WAITS = 100;
const HOLD_BASE_MS = 5_000;
const HOLD_MAX_MS = 5 * 60_000;
/** Another file moved data this recently: the connection is fine, the trouble is this file's. */
const HEALTHY_WINDOW_MS = 60_000;
/** A job or account read from the database is used again for this long. */
const JOB_CACHE_MS = 5000;
const ACCOUNT_CACHE_MS = 60_000;
/** How often accounts whose daily window ended are reset. */
const RESET_EVERY_MS = 30_000;
/**
 * Drive refusing uploads this often, over at least this long, with nothing getting through
 * in between, means the account reached Google's own daily upload limit (750 GB in any 24
 * hours, counted by Google), not a passing rate limit.
 */
const LIMIT_HITS = 5;
const LIMIT_SPAN_MS = 3 * 60_000;
/** Google does not say when its window frees up: try the account again after this long. */
const LIMIT_RETRY_MS = 60 * 60_000;
/** Marks an account as at its limit for every check (the app's, the sleep check's), whatever the cap in Settings. */
const LIMIT_FULL_BYTES = 750_000_000_000;

export interface CreateJobInput {
  userId: string;
  name: string;
  sourceAccountId: string;
  destAccountId: string;
  sourceSelection: SelectionEntry[];
  destFolderId: string;
  destFolderPath?: string;
  mode?: JobMode;
  options?: Record<string, unknown>;
  server?: RunChoice;
  /** For a transfer split by size: the machine that lists its files. */
  planner?: TransferServer;
}

/**
 * all: plans and carries every transfer in this process (development and tests).
 * app: the web app. Keeps the transfers in the database and tells the servers; no file data passes through.
 * server: a transfer server. Carries only the transfers marked for it.
 */
export type EngineRole =
  | { kind: 'all' }
  | { kind: 'app'; tell: (signal: WorkSignal) => void }
  | { kind: 'server'; name: TransferServer };

/** Split a Readable into fixed-size chunks (last chunk may be smaller). */
async function* chunkStream(stream: Readable, chunkSize: number): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let len = 0;
  for await (let piece of stream as AsyncIterable<Buffer>) {
    while (len + piece.length >= chunkSize) {
      const cut = chunkSize - len;
      parts.push(piece.subarray(0, cut));
      const chunk = Buffer.concat(parts, chunkSize);
      parts = []; // freed before the caller gets to work
      len = 0;
      yield chunk;
      piece = piece.subarray(cut);
    }
    if (piece.length > 0) {
      parts.push(piece);
      len += piece.length;
    }
  }
  if (len > 0) yield Buffer.concat(parts, len);
}

/** Chunks downloaded ahead of the upload, at most. */
const READ_AHEAD = 3;

/**
 * In-process transfer engine backed by a Postgres SKIP LOCKED queue.
 * Streams MEGA→Drive in bounded chunks with per-chunk checkpoints, so a restart
 * resumes from committed_offset instead of re-uploading. Single-process for now;
 * Redis Streams + multi-worker slot in later without schema changes.
 */

export class TransferEngine {
  private readonly workerId = `worker-${randomUUID().slice(0, 8)}`;
  private readonly limit: ReturnType<typeof pLimit>;
  private readonly registry: IProviderRegistry;
  private running = false;
  private poll: NodeJS.Timeout | null = null;
  private active = new Map<string, { ac: AbortController; jobId: string; small: boolean }>();
  /** Files in the extra small-file places. */
  private small = 0;
  /** No small file was waiting: do not ask again before this time. */
  private smallIdleUntil = 0;
  /** Until when the big places stop asking for big files first (none were waiting). */
  private bigIdleUntil = 0;
  private pumping = false;
  private pumpAgain = false;
  private resetCheckedAt = 0;
  private readonly jobCache = new Map<string, { at: number; job: ReturnType<TransferEngine['getJob']> }>();
  private readonly accountCache = new Map<string, { at: number; row: Promise<AccountRow> }>();
  private pausedJobs = new Set<string>();
  /** accountId -> last time we notified about its daily cap, to avoid spamming. */
  private capNotified = new Map<string, number>();
  private readonly folders = new DestFolders();
  /** jobId -> folder dating in progress. */
  private readonly dating = new Map<string, Promise<void>>();
  // Outage handling: no new file is started before holdUntil; any chunk that gets through clears it.
  private holdUntil = 0;
  private holds = 0;
  private lastChunkAt = 0;
  private pumpFailing = false;
  private readonly outageWaits = new Map<string, number>();
  /** destination account -> Drive's upload refusals since anything last got through to it. */
  private readonly limitHits = new Map<string, { first: number; n: number }>();
  /** jobId -> bytes sent lately, for the live speed. */
  private readonly meters = new Map<string, { since: number; sent: { at: number; bytes: number }[] }>();
  /** jobId -> time spent downloading and uploading, not yet saved. */
  private readonly pace = new Map<string, { down: LegClock; up: LegClock; savedAt: number }>();
  /** What this route measured of each job since it started on it, for the averages on its card. */
  private readonly paceSum = new Map<string, { down: { bytes: number; ms: number }; up: { bytes: number; ms: number } }>();
  /** Jobs whose files are being listed here. */
  private readonly preparing = new Set<string>();
  private tidiedAt = Date.now();
  /** In the app: what each transfer server last said. */
  private readonly reported = new Map<string, { at: number; jobs: Live }>();

  /** Lists the source from the database where that is possible. Set at start-up. */
  sourceLister?: (accountId: string) => Promise<Pick<CloudProvider, 'listFiles' | 'listFolders' | 'getMetadata'> | null>;

  /** The Cloudflare Worker that carries the bytes of transfers marked 'cloudflare'. Set at start-up. */
  cloudflare?: CloudflareRoute;

  /**
   * Files at once here, instead of the number in Settings. The Cloudflare route sets it: the
   * Worker moves the bytes, this process only gives instructions, so many files cost little.
   */
  filesAtOnce?: number;

  /** Set: takes no new files. Those under way still finish. */
  draining = false;

  private get maxFiles(): number {
    return this.filesAtOnce ?? this.config.engine.maxFiles;
  }

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
    private readonly log: LogService,
    private readonly events: EventService,
    private readonly bus: ProgressBus,
    private readonly metrics: Metrics,
    registry?: IProviderRegistry,
    private readonly role: EngineRole = { kind: 'all' },
  ) {
    this.registry = registry ?? new ProviderRegistry(config);
    this.limit = pLimit(config.engine.maxFiles); // set again before each claim
  }

  getRegistry(): IProviderRegistry {
    return this.registry;
  }

  /** False in the web app, where other machines do it. */
  get carriesTransfers(): boolean {
    return this.role.kind !== 'app';
  }

  private tell(signal: WorkSignal): void {
    if (this.role.kind === 'app') this.role.tell(signal);
  }

  /**
   * The jobs this process looks after (lists their files, finishes them). Undefined: all of
   * them. A transfer split by size is looked after by its planner and carried by every route.
   */
  private get mine() {
    return this.role.kind === 'server' ? or(eq(jobs.server, this.role.name), eq(jobs.planner, this.role.name)) : undefined;
  }

  /**
   * Files this process may have left half done: those of its own jobs, and of a split
   * transfer only the ones it took itself, so it never puts back another route's work.
   */
  private get myFiles() {
    if (this.role.kind !== 'server') return undefined;
    return or(
      inArray(jobFiles.jobId, this.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.server, this.role.name))),
      and(
        eq(jobFiles.carriedBy, this.role.name),
        inArray(jobFiles.jobId, this.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.server, SPLIT))),
      ),
    );
  }

  /** A message from the app to this transfer server. */
  handle(s: WorkSignal): void {
    if (s.op === 'look') void this.look();
    else if (s.op === 'stop') this.stopFiles(s);
    else if (s.op === 'forget') this.registry.invalidate(s.accountId);
    else if (s.op === 'date') {
      void this.getJob(s.jobId)
        .then((job) =>
          job && this.role.kind === 'server' && (job.server === this.role.name || job.planner === this.role.name) ? this.dateFolders(s.jobId) : undefined,
        )
        .catch(() => {}); // done at the next start
    }
  }

  forgetAccount(accountId: string): void {
    this.registry.invalidate(accountId);
    this.tell({ op: 'forget', accountId });
  }

  forgetAll(): void {
    this.registry.invalidateAll?.();
  }

  settingsChanged(): void {
    this.tell({ op: 'settings' });
  }

  private stopFiles(which: { jobId?: string; fileId?: string }): void {
    for (const [id, e] of this.active) if (id === which.fileId || e.jobId === which.jobId) e.ac.abort();
    this.tell({ op: 'stop', jobId: which.jobId, fileId: which.fileId });
  }

  /** On a transfer server: do what the database says, also when a message from the app got lost. */
  private async look(): Promise<void> {
    if (this.role.kind === 'server' && this.running) {
      try {
        const fresh = this.draining ? [] : await this.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.state, 'queued'), this.mine));
        for (const { id } of fresh) this.prepare(id);
        if (Date.now() - this.tidiedAt > TIDY_MS) {
          this.tidiedAt = Date.now();
          await this.tidy();
        }
        if (this.active.size > 0) {
          const unwanted = await this.db
            .select({ id: jobFiles.id })
            .from(jobFiles)
            .innerJoin(jobs, eq(jobs.id, jobFiles.jobId))
            .where(
              and(
                inArray(jobFiles.id, [...this.active.keys()]),
                or(inArray(jobs.state, ['paused', 'cancelled']), eq(jobFiles.paused, true), eq(jobFiles.state, 'cancelled')),
              ),
            );
          for (const { id } of unwanted) this.active.get(id)?.ac.abort();
        }
      } catch {
        /* the pump below reports it, and the next look tries again */
      }
    }
    await this.pump();
  }

  /**
   * The database is on another machine here, so it can be away just when a file or job ends.
   * Puts such work back in line, which otherwise only a restart would do.
   */
  private async tidy(): Promise<void> {
    await this.db
      .update(jobFiles)
      .set({ claimedBy: null, state: 'pending', updatedAt: new Date() })
      .where(
        and(
          inArray(jobFiles.state, ['downloading', 'uploading']),
          this.myFiles,
          this.active.size > 0 ? notInArray(jobFiles.id, [...this.active.keys()]) : undefined,
          sql`${jobFiles.claimHeartbeatAt} < now() - interval '2 minutes'`, // not one that is being claimed right now
        ),
      );
    const open = await this.db
      .select({ id: jobs.id, userId: jobs.userId, state: jobs.state })
      .from(jobs)
      .where(and(inArray(jobs.state, [...UNPLANNED, 'running']), this.mine));
    for (const job of open) {
      if (this.preparing.has(job.id)) continue;
      if (job.state === 'running') await this.maybeFinishJob(job.id, job.userId);
      else this.prepare(job.id);
    }
  }

  async start(): Promise<void> {
    if (this.role.kind === 'app') return;
    this.running = true;
    await this.recover();
    this.poll = setInterval(() => void this.look(), POLL_INTERVAL_MS);
    this.poll.unref();
    void this.pump();
    this.log.info('engine', 'engine started', { workerId: this.workerId, maxFiles: this.maxFiles });
    await this.events.append('WorkerStarted', { workerId: this.workerId });
  }

  async stop(): Promise<void> {
    if (this.role.kind === 'app') return;
    this.running = false;
    if (this.poll) clearInterval(this.poll);
    for (const e of this.active.values()) e.ac.abort();
    // Give in-flight chunk writes a moment to checkpoint.
    await new Promise((r) => setTimeout(r, 500));
    await this.events.append('WorkerStopped', { workerId: this.workerId });
  }

  /** On boot, release stale claims so files become re-claimable and resume. */
  private async recover(): Promise<void> {
    const reset = await this.db
      .update(jobFiles)
      .set({ claimedBy: null, state: 'pending', updatedAt: new Date() })
      .where(
        and(
          inArray(jobFiles.state, ['downloading', 'uploading']),
          this.myFiles,
        ),
      )
      .returning({ id: jobFiles.id });
    if (reset.length > 0) {
      this.log.warn('engine', 'recovered in-flight files after restart', { count: reset.length });
      await this.events.append('EngineRecovered', { files: reset.length });
    }
    // Resume jobs that were mid-flight.
    await this.db
      .update(jobs)
      .set({ state: 'running', updatedAt: new Date() })
      .where(and(inArray(jobs.state, ['retrying']), this.mine));
    // Jobs stopped while their files were still being listed: nothing is stored yet, so list again.
    const unplanned = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(inArray(jobs.state, UNPLANNED), this.mine));
    for (const { id } of unplanned) this.prepare(id);
    // Finished jobs whose folder dates were cut short by a stop or an outage.
    const undated = await this.db
      .selectDistinct({ id: jobs.id })
      .from(jobs)
      .innerJoin(jobFolders, and(eq(jobFolders.jobId, jobs.id), isNull(jobFolders.datedAt)))
      .where(and(inArray(jobs.state, ['completed', 'failed']), this.mine));
    for (const { id } of undated) void this.dateFolders(id);
  }

  // ── job lifecycle ──────────────────────────────────────────────────────────

  async createJob(input: CreateJobInput): Promise<string> {
    const [job] = await this.db
      .insert(jobs)
      .values({
        userId: input.userId,
        name: input.name,
        server: input.server,
        planner: input.server === SPLIT ? input.planner : null,
        sourceAccountId: input.sourceAccountId,
        destAccountId: input.destAccountId,
        sourceSelection: input.sourceSelection,
        destFolderId: input.destFolderId,
        destFolderPath: input.destFolderPath,
        mode: input.mode ?? 'copy',
        options: input.options ?? {},
        state: 'queued',
      })
      .returning({ id: jobs.id });
    if (!job) throw new Error('job insert failed');
    await this.events.append('JobCreated', { jobId: job.id, name: input.name }, input.userId);
    this.prepare(job.id);
    return job.id;
  }

  private prepare(jobId: string): void {
    if (this.role.kind === 'app') return this.tell({ op: 'look' });
    if (this.preparing.has(jobId)) return;
    this.preparing.add(jobId);
    void this.prepareJob(jobId)
      .catch((err) => {
        this.log.error('engine', 'prepareJob failed', { err: (err as Error).message }, { jobId });
        return this.failJob(jobId, (err as Error).message);
      })
      .catch((again: unknown) => this.log.error('engine', 'job could not be marked failed', { err: String(again) }, { jobId }))
      .finally(() => this.preparing.delete(jobId));
  }

  /** What a job is doing right now: bytes per second, and how many files are on their way. */
  live(jobId: string): Live[string] {
    if (this.role.kind === 'app') {
      // Added up: a transfer split by size is carried by several routes at once.
      const all = Object.values(this.liveByRoute(jobId));
      return { speedBps: all.reduce((a, j) => a + j.speedBps, 0), activeFiles: all.reduce((a, j) => a + j.activeFiles, 0) };
    }
    const activeFiles = [...this.active.values()].filter((e) => e.jobId === jobId).length;
    const sum = this.paceSum.get(jobId);
    const rate = (l?: { bytes: number; ms: number }) => (l && l.ms > 0 ? Math.round((l.bytes * 1000) / l.ms) : null);
    const averages = { downloadBps: rate(sum?.down), uploadBps: rate(sum?.up) };
    const meter = this.meters.get(jobId);
    if (!meter || activeFiles === 0) return { speedBps: 0, activeFiles, ...averages };
    const now = Date.now();
    meter.sent = meter.sent.filter((s) => now - s.at < SPEED_WINDOW_MS);
    const bytes = meter.sent.reduce((a, s) => a + s.bytes, 0);
    const span = Math.max(1000, Math.min(SPEED_WINDOW_MS, now - meter.since));
    return { speedBps: Math.round((bytes * 1000) / span), activeFiles, ...averages };
  }

  /** In the app: what each route says of one job, for a transfer several of them carry. */
  liveByRoute(jobId: string): Live {
    const out: Live = {};
    for (const [server, r] of this.reported) {
      const job = r.jobs[jobId];
      if (job && Date.now() - r.at < LIVE_MS) out[server] = job;
    }
    return out;
  }

  /** The same for every job with files on their way, to send to the app. */
  liveJobs(): Live {
    const ids = new Set([...this.active.values()].map((e) => e.jobId));
    return Object.fromEntries([...ids].map((id) => [id, this.live(id)]));
  }

  /** In the app: a transfer server tells how its jobs go. */
  heard(server: string, live: Live): void {
    this.reported.set(server, { at: Date.now(), jobs: live });
  }

  private paceOf(jobId: string) {
    let p = this.pace.get(jobId);
    if (!p) this.pace.set(jobId, (p = { down: new LegClock(), up: new LegClock(), savedAt: Date.now() }));
    return p;
  }

  /** Add what was measured since the last time to the job. Only statistics: a failure must not stop a file. */
  private async savePace(jobId: string): Promise<void> {
    const p = this.pace.get(jobId);
    if (!p) return;
    p.savedAt = Date.now();
    const [down, up] = [p.down.take(), p.up.take()];
    if (down.ms + up.ms + down.bytes + up.bytes === 0) return;
    const sum = this.paceSum.get(jobId) ?? { down: { bytes: 0, ms: 0 }, up: { bytes: 0, ms: 0 } };
    sum.down.bytes += down.bytes;
    sum.down.ms += down.ms;
    sum.up.bytes += up.bytes;
    sum.up.ms += up.ms;
    this.paceSum.set(jobId, sum);
    await this.db
      .update(jobs)
      .set({
        downloadedBytes: sql`${jobs.downloadedBytes} + ${down.bytes}::bigint`,
        downloadMs: sql`${jobs.downloadMs} + ${down.ms}::bigint`,
        uploadedBytes: sql`${jobs.uploadedBytes} + ${up.bytes}::bigint`,
        uploadMs: sql`${jobs.uploadMs} + ${up.ms}::bigint`,
      })
      .where(eq(jobs.id, jobId))
      .catch((err: Error) => this.log.warn('engine', 'average speed not saved', { err: err.message }, { jobId }));
  }

  private async prepareJob(jobId: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job || !UNPLANNED.includes(job.state)) return; // planned or cancelled meanwhile
    const opts = parseTransferOptions(job.options);
    await this.setJobState(jobId, 'preparing');
    await this.setJobState(jobId, 'scanning');
    this.publishJobState(jobId, 'scanning');

    const source = await withRetry(() => this.connectAccount(job.sourceAccountId));
    const listed = await this.sourceLister?.(job.sourceAccountId).catch((err: Error) => {
      this.log.warn('engine', 'file list not usable, asking the source itself', { err: err.message }, { jobId });
      return null;
    });
    const { files: scanned, emptyDirs, folders } = await scanSelection(listed ?? source, job.sourceSelection as SelectionEntry[], opts.recurse);

    await this.setJobState(jobId, 'planning');

    // 1) selective-transfer filters (type / size / name / date), grouped by destination folder
    const planned: PlannedFile[] = [];
    const byFolder = new Map<string, ScannedFile[]>();
    for (const f of scanned) {
      const reason = f.unavailable ?? filterReason(f, opts);
      if (reason) {
        planned.push({ file: f, destName: f.name, replaces: [], skipReason: reason });
        continue;
      }
      const key = JSON.stringify(f.dirs);
      const group = byFolder.get(key);
      if (group) group.push(f);
      else byFolder.set(key, [f]);
    }

    // 2) conflict policy, per folder, against what is there before this job starts.
    // A listing that fails stops the job: guessing "nothing there" would make duplicates.
    const dest = await this.connectAccount(job.destAccountId);
    this.folders.forget();
    const lookups = pLimit(8);
    const groups = await Promise.all(
      [...byFolder.values()].map((group) =>
        lookups(async () => {
          const folderId = await this.folders.find(dest, job.destAccountId, job.destFolderId, group[0]!.dirs);
          const existing = folderId ? await withRetry(() => dest.listFiles(folderId)) : [];
          return planFolder(group, existing, opts.conflictPolicy);
        }),
      ),
    );
    for (const group of groups) for (const p of group) planned.push(p);

    const survivors = planned.filter((p) => !p.skipReason);
    const skipped = planned.filter((p) => p.skipReason);
    const totalBytes = survivors.reduce((a, p) => a + p.file.sizeBytes, 0);

    if ((await this.getJob(jobId))?.state === 'cancelled') return; // while the files were being listed

    // PostgreSQL takes at most 65,535 parameters per statement, so insert in batches.
    // One transaction: the job has either all of its files or none.
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < planned.length; i += INSERT_BATCH) {
        await tx.insert(jobFiles).values(
          planned.slice(i, i + INSERT_BATCH).map(({ file: f, destName, replaces, skipReason, conflict = false }) => ({
            jobId,
            conflict,
            paused: conflict,
            state: skipReason ? ('skipped' as const) : ('pending' as const),
            sourceNodeId: f.sourceNodeId,
            sourcePath: f.sourcePath,
            destParentId: job.destFolderId,
            destDirs: f.dirs,
            destName,
            replaces: replaces.length > 0 ? replaces : null,
            sizeBytes: f.sizeBytes,
            chunkSize: skipReason ? null : this.config.engine.chunkSize,
            error: skipReason ?? null,
            finishedAt: skipReason ? new Date() : null,
          })),
        );
      }
      for (let i = 0; i < folders.length; i += INSERT_BATCH) {
        await tx.insert(jobFolders).values(folders.slice(i, i + INSERT_BATCH).map((f) => ({ jobId, ...f })));
      }
      await tx
        .update(jobs)
        .set({
          totalFiles: survivors.length,
          totalBytes,
          skippedFiles: skipped.length,
          state: 'running',
          startedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(jobs.id, jobId));
    });
    await this.events.append('JobPlanned', { jobId, files: survivors.length, skipped: skipped.length, totalBytes }, job.userId);
    await this.events.append('JobStarted', { jobId }, job.userId);
    this.publishJobState(jobId, 'running');
    if (survivors.length > 0) void this.pump();
    await this.createEmptyFolders(jobId, dest, job.destAccountId, job.destFolderId, emptyDirs);
    if (survivors.length === 0) {
      // Nothing to transfer (all filtered/skipped) — close the job out immediately.
      await this.maybeFinishJob(jobId, job.userId);
    } else if (emptyDirs.length > 0) {
      // The files may have finished first, before the last empty folder was there to be dated.
      const now = await this.getJob(jobId);
      if (now?.state === 'completed' || now?.state === 'failed') await this.dateFolders(jobId, true);
    }
  }

  /**
   * Give the destination folders the dates of their source folders. Runs after the last
   * file, because adding files can change a folder's date. Runs for one job never overlap.
   * Failures are logged, never fail the job, and are tried again at the next start.
   */
  private dateFolders(jobId: string, again = false): Promise<void> {
    if (this.role.kind === 'app') {
      this.tell({ op: 'date', jobId });
      return Promise.resolve();
    }
    const run = (this.dating.get(jobId) ?? Promise.resolve())
      .then(() => this.setFolderDates(jobId, again))
      .catch((err: unknown) => {
        this.log.warn('engine', 'folder dates could not be set', { err: (err as Error).message }, { jobId });
      })
      .finally(() => {
        if (this.dating.get(jobId) === run) this.dating.delete(jobId);
      });
    this.dating.set(jobId, run);
    return run;
  }

  private async setFolderDates(jobId: string, again: boolean): Promise<void> {
    if (again) await this.db.update(jobFolders).set({ datedAt: null }).where(eq(jobFolders.jobId, jobId));
    const todo = await this.db
      .select()
      .from(jobFolders)
      .where(and(eq(jobFolders.jobId, jobId), isNull(jobFolders.datedAt)));
    const job = todo.length > 0 ? await this.getJob(jobId) : null;
    if (!job) return;
    const dest = await withRetry(() => this.connectAccount(job.destAccountId));
    if (!dest.setModified) return;
    const limit = pLimit(4);
    await Promise.all(
      todo.map((f) =>
        limit(async () => {
          if (!this.running) return; // picked up at the next start
          try {
            // Missing when all its files were filtered out: then there is nothing to date.
            const id = await this.folders.find(dest, job.destAccountId, job.destFolderId, f.dirs);
            if (id) await withRetry(() => dest.setModified!(id, f.modified));
            await this.db.update(jobFolders).set({ datedAt: new Date() }).where(eq(jobFolders.id, f.id));
          } catch (err) {
            this.log.warn(
              'engine',
              'original folder date could not be set',
              { path: f.dirs.join('/'), wanted: f.modified.toISOString(), err: (err as Error).message },
              { jobId },
            );
          }
        }),
      ),
    );
  }

  /** Folders without files are part of the tree too. A failure is logged and never fails the job. */
  private async createEmptyFolders(
    jobId: string,
    dest: CloudProvider,
    accountId: string,
    rootId: string,
    emptyDirs: string[][],
  ): Promise<void> {
    for (const dirs of emptyDirs) {
      try {
        await this.folders.ensure(dest, accountId, rootId, dirs);
      } catch (err) {
        this.log.warn('engine', 'empty folder could not be created', { path: dirs.join('/'), err: (err as Error).message }, { jobId });
      }
    }
  }

  /** Global pause: stop the whole job and abort its in-flight files (checkpoints kept). */
  async pause(jobId: string): Promise<void> {
    this.pausedJobs.add(jobId);
    await this.setJobState(jobId, 'paused');
    this.stopFiles({ jobId });
    this.publishJobState(jobId, 'paused');
    await this.events.append('JobPaused', { jobId });
  }

  /** Global resume: only files NOT individually paused become claimable again. */
  async resume(jobId: string): Promise<void> {
    this.pausedJobs.delete(jobId);
    await this.setJobState(jobId, 'running');
    this.publishJobState(jobId, 'running');
    await this.events.append('JobResumed', { jobId });
    void this.pump();
  }

  async cancel(jobId: string): Promise<void> {
    const now = new Date();
    await this.db.update(jobs).set({ state: 'cancelled', finishedAt: now, updatedAt: now }).where(eq(jobs.id, jobId));
    await this.db
      .update(jobFiles)
      .set({ state: 'cancelled', claimedBy: null, finishedAt: now, updatedAt: now })
      .where(and(eq(jobFiles.jobId, jobId), inArray(jobFiles.state, ['pending', 'downloading', 'uploading'])));
    this.stopFiles({ jobId }); // what is on its way
    this.publishJobState(jobId, 'cancelled');
    await this.events.append('JobCancelled', { jobId });
  }

  async retry(jobId: string): Promise<void> {
    await this.db
      .update(jobFiles)
      .set({ state: 'pending', attempt: 0, error: null, updatedAt: new Date() })
      .where(and(eq(jobFiles.jobId, jobId), eq(jobFiles.state, 'failed')));
    // More files will arrive, so the folders need their dates again afterwards.
    await this.db.update(jobFolders).set({ datedAt: null }).where(eq(jobFolders.jobId, jobId));
    await this.db
      .update(jobs)
      .set({ state: 'running', failedFiles: 0, error: null, updatedAt: new Date() })
      .where(eq(jobs.id, jobId));
    this.publishJobState(jobId, 'running');
    void this.pump();
  }

  // ── per-file (selective) controls ────────────────────────────────────────────

  /** Selectively pause one file. It stays paused across a global resume until resumed. */
  async pauseFile(fileId: string): Promise<void> {
    await this.db.update(jobFiles).set({ paused: true, updatedAt: new Date() }).where(eq(jobFiles.id, fileId));
    this.stopFiles({ fileId }); // now if mid-transfer; checkpoint is kept
    const row = await this.fileRow(fileId);
    if (row) this.bus.publish({ t: 'file.state', jobId: row.jobId, fileId, state: 'pending', attempt: 0 });
  }

  async resumeFile(fileId: string): Promise<void> {
    await this.db.update(jobFiles).set({ paused: false, updatedAt: new Date() }).where(and(eq(jobFiles.id, fileId), eq(jobFiles.conflict, false)));
    void this.pump();
  }

  async cancelFile(fileId: string): Promise<void> {
    // Set terminal state first so the abort handler doesn't requeue it.
    await this.db
      .update(jobFiles)
      .set({ state: 'cancelled', claimedBy: null, finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(jobFiles.id, fileId));
    this.stopFiles({ fileId });
    const row = await this.fileRow(fileId);
    if (row) {
      this.bus.publish({ t: 'file.state', jobId: row.jobId, fileId, state: 'cancelled', attempt: 0 });
      await this.maybeFinishJob(row.jobId, row.userId);
    }
  }

  /** Carry out the user's choice for one file that already exists, or for all that still wait. */
  async resolveConflicts(jobId: string, action: 'skip' | 'replace' | 'rename', fileId?: string): Promise<number> {
    const waiting = and(
      eq(jobFiles.jobId, jobId),
      eq(jobFiles.conflict, true),
      eq(jobFiles.state, 'pending'),
      fileId ? eq(jobFiles.id, fileId) : undefined,
    );
    const job = await this.getJob(jobId);
    if (!job) return 0;
    const now = new Date();

    if (action === 'skip') {
      const n = await this.db.transaction(async (tx) => {
        const rows = await tx
          .update(jobFiles)
          .set({ state: 'skipped', conflict: false, paused: false, error: 'already exists', finishedAt: now, updatedAt: now })
          .where(waiting)
          .returning({ size: jobFiles.sizeBytes });
        const bytes = rows.reduce((a, r) => a + r.size, 0);
        await tx
          .update(jobs)
          .set({
            totalFiles: sql`${jobs.totalFiles} - ${rows.length}::int`,
            totalBytes: sql`${jobs.totalBytes} - ${bytes}::bigint`,
            skippedFiles: sql`${jobs.skippedFiles} + ${rows.length}::int`,
            updatedAt: now,
          })
          .where(eq(jobs.id, jobId));
        return rows.length;
      });
      if (n > 0) await this.maybeFinishJob(jobId, job.userId);
      return n;
    }

    const go = { conflict: false, paused: false, updatedAt: now };
    let n = 0;
    if (action === 'replace') {
      n = (await this.db.update(jobFiles).set(go).where(waiting).returning({ id: jobFiles.id })).length;
    } else {
      const rows = await this.db.select().from(jobFiles).where(waiting).orderBy(jobFiles.sourcePath);
      const dest = rows.length > 0 ? await this.connectAccount(job.destAccountId) : null;
      if (this.role.kind === 'app') this.folders.forget(); // the transfer server may have made folders since
      const takenIn = new Map<string, Set<string>>();
      for (const f of rows) {
        const dirs = f.destDirs ?? [];
        const key = JSON.stringify(dirs);
        let taken = takenIn.get(key);
        if (!taken) {
          const folderId = await this.folders.find(dest!, job.destAccountId, job.destFolderId, dirs);
          const there = folderId ? await withRetry(() => dest!.listFiles(folderId)) : [];
          const coming = await this.db
            .select({ name: jobFiles.destName })
            .from(jobFiles)
            .where(and(eq(jobFiles.jobId, jobId), sql`${jobFiles.destDirs} = ${key}::jsonb`));
          taken = new Set([...there, ...coming].map((e) => (e.name ?? '').toLowerCase()));
          takenIn.set(key, taken);
        }
        const destName = uniqueName(f.destName ?? f.sourcePath.split('/').pop()!, taken);
        taken.add(destName.toLowerCase());
        const done = await this.db
          .update(jobFiles)
          .set({ ...go, destName, replaces: null })
          .where(and(eq(jobFiles.id, f.id), eq(jobFiles.conflict, true)))
          .returning({ id: jobFiles.id });
        n += done.length;
      }
    }
    void this.pump();
    return n;
  }

  private async fileRow(fileId: string): Promise<{ jobId: string; userId: string } | null> {
    const rows = await this.db
      .select({ jobId: jobFiles.jobId, userId: jobs.userId })
      .from(jobFiles)
      .innerJoin(jobs, eq(jobs.id, jobFiles.jobId))
      .where(eq(jobFiles.id, fileId))
      .limit(1);
    return rows[0] ?? null;
  }

  // ── worker pump ──────────────────────────────────────────────────────────────

  /** Never rejects: a database that is restarting or asleep must not end the process. The poll tries again. */
  private async pump(): Promise<void> {
    if (this.role.kind === 'app') return this.tell({ op: 'look' });
    try {
      await this.claimFiles();
      this.pumpFailing = false;
    } catch (err) {
      // Once per outage, not every two seconds.
      if (!this.pumpFailing) this.log.warn('engine', 'could not look for work, trying again', { err: String(err) });
      this.pumpFailing = true;
    }
  }

  /**
   * Gives the open transfers of this server to another one, once nothing of them is under way
   * here: the other server would otherwise put files back in line that are still being sent.
   * Set `draining` first. Returns how many were given away.
   */
  async handOver(to: TransferServer): Promise<number> {
    if (this.role.kind !== 'server' || !this.draining || this.pumping || this.active.size > 0 || this.preparing.size > 0) return 0;
    const moved = await this.db
      .update(jobs)
      .set({ server: to, updatedAt: new Date() })
      .where(and(eq(jobs.server, this.role.name), inArray(jobs.state, [...UNPLANNED, 'running', 'retrying', 'paused'])))
      .returning({ id: jobs.id });
    return moved.length;
  }

  /** One look for work at a time; a look asked for meanwhile runs right after. */
  private async claimFiles(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.claimRound();
      } while (this.pumpAgain && this.running);
    } finally {
      this.pumping = false;
    }
  }

  private async claimRound(): Promise<void> {
    if (!this.running || this.draining) return;
    // Reset any destination account whose 24h window has elapsed, so jobs that
    // were paused at the daily cap become claimable again automatically.
    if (Date.now() - this.resetCheckedAt > RESET_EVERY_MS) {
      this.resetCheckedAt = Date.now();
      await this.db
        .execute(
          sql`UPDATE provider_accounts pa SET uploaded_24h = (
                SELECT COALESCE(sum(u.bytes), 0) FROM upload_usage u
                WHERE u.account_id = pa.id AND u.at > now() - interval '24 hours'),
              uploaded_24h_reset_at = NULL
              WHERE uploaded_24h_reset_at IS NOT NULL AND uploaded_24h_reset_at <= now()`,
        )
        .catch(() => undefined);
      await this.db.execute(sql`DELETE FROM upload_usage WHERE at < now() - interval '2 days'`).catch(() => undefined);
    }
    this.limit.concurrency = this.maxFiles; // can be changed in Settings
    while (this.running && !this.draining && Date.now() >= this.holdUntil) {
      // The places set in Settings take any file; the extra places only small ones,
      // which need little memory and spend their time waiting on requests.
      const big = this.maxFiles - (this.active.size - this.small);
      const small = Date.now() >= this.smallIdleUntil ? QUICK.laneFiles - this.small : 0;
      let started = 0;
      if (big > 0) {
        // The places set in Settings go to big files first: they carry the bytes, and
        // left to path order they spent their time on small files the extra places
        // already cover. With no big file waiting they take any file.
        let got = 0;
        if (Date.now() >= this.bigIdleUntil) {
          got = this.startFiles(await this.claimNextFiles(Math.min(big, QUICK.claimBatch), { over: QUICK.laneMaxBytes }), false);
          if (got === 0) this.bigIdleUntil = Date.now() + POLL_INTERVAL_MS * 5;
        }
        if (got === 0) got = this.startFiles(await this.claimNextFiles(Math.min(big, QUICK.claimBatch), {}), false);
        started += got;
      }
      if (small > 0 && this.running) {
        const got = this.startFiles(await this.claimNextFiles(Math.min(small, QUICK.claimBatch), { atMost: QUICK.laneMaxBytes }), true);
        if (got === 0) this.smallIdleUntil = Date.now() + POLL_INTERVAL_MS * 5;
        started += got;
      }
      if (started === 0) break;
    }
  }

  private startFiles(files: ClaimedFile[], small: boolean): number {
    for (const file of files) {
      const ac = new AbortController();
      this.active.set(file.id, { ac, jobId: file.jobId, small });
      if (small) this.small++;
      if (!this.meters.has(file.jobId)) this.meters.set(file.jobId, { since: Date.now(), sent: [] });
      const run = small ? this.transferFile(file, ac.signal) : this.limit(() => this.transferFile(file, ac.signal));
      void run
        .catch((err) => this.log.error('engine', 'transferFile crashed', { err: (err as Error).message }, { jobFileId: file.id }))
        .finally(() => {
          this.active.delete(file.id);
          if (small) this.small--;
          if (![...this.active.values()].some((e) => e.jobId === file.jobId)) {
            void this.savePace(file.jobId); // takes what was measured before it is dropped
            this.meters.delete(file.jobId);
            this.pace.delete(file.jobId);
          }
          void this.pump();
        });
    }
    return files.length;
  }

  /**
   * Up to `n` waiting files: at most `atMost` bytes each, or over `over` bytes, when given.
   * Of a transfer split by size a route first takes the files of its own band; with none
   * left anywhere it takes the nearest sizes there are, rather than stand idle (not in the
   * small-file places, which are for small files only).
   */
  private async claimNextFiles(n: number, size: { atMost?: number; over?: number }): Promise<ClaimedFile[]> {
    const own = await this.claimQuery(n, size, false);
    if (own.length > 0 || this.role.kind !== 'server' || !isSplitRoute(this.role.name) || size.atMost !== undefined || size.over !== undefined) return own;
    return this.claimQuery(n, size, true);
  }

  private async claimQuery(n: number, size: { atMost?: number; over?: number }, near: boolean): Promise<ClaimedFile[]> {
    const sizeOk = (col: SQL) =>
      size.atMost !== undefined
        ? sql`AND ${col} <= ${size.atMost}`
        : size.over !== undefined
          ? sql`AND ${col} > ${size.over}`
          : sql``;
    const route = this.role.kind === 'server' ? this.role.name : null;
    const bands = this.config.engine.bands;
    // Of the transfer: split by size between the routes, and Cloudflare taking part in it.
    const split = sql`(j.server = ${SPLIT})`;
    const cf = sql`(sa.provider_id = 'mega' AND pa.provider_id = 'gdrive')`;
    const routeOk =
      route === null
        ? sql``
        : route === 'cloudflare'
          ? sql`AND (j.server = 'cloudflare' OR (j.server = ${SPLIT} AND ${cf}))`
          : isSplitRoute(route)
            ? sql`AND j.server IN (${route}, ${SPLIT})`
            : sql`AND j.server = ${route}`;
    // The band is checked on the oldest job's files only after it is picked, from pick.split and pick.cf.
    // Files Cloudflare ran out of processor time on, handed to Oracle (handOffFromCloudflare).
    const cpuHit = (row: SQL) => sql`COALESCE(${row}.error LIKE ${CF_CPU_ERROR + '%'}, false)`;
    const bandOk = (col: SQL, sp: SQL, c: SQL, row: SQL) => {
      if (route === 'cloudflare') return sql`${near ? sql`` : bandSql(route, bands, col, sp, c)} AND NOT (${sp} AND ${cpuHit(row)})`;
      if (!isSplitRoute(route) || near) return sql``;
      if (route === 'oracle') return sql`AND ((TRUE ${bandSql(route, bands, col, sp, c)}) OR (${sp} AND ${cpuHit(row)}))`;
      return bandSql(route, bands, col, sp, c);
    };
    const order =
      near && isSplitRoute(route)
        ? nearSql(route, bands, sql`jf.size_bytes`, sql`pick.cf`)
        : size.over !== undefined
          ? sql`jf.size_bytes DESC`
          : sql`jf.source_path`;
    const cap = this.config.engine.destDailyCapBytes;
    const res = await this.db.execute(sql`
      WITH pick AS (
        -- The oldest running job with a file to give.
        SELECT j.id, ${split} AS split, ${cf} AS cf, ${cap}::bigint - u.used AS room FROM jobs j
        JOIN provider_accounts pa ON pa.id = j.dest_account_id
        JOIN provider_accounts sa ON sa.id = j.source_account_id
        -- What the account took in the last 24 hours, and what is still on its way into it.
        CROSS JOIN LATERAL (
          SELECT (SELECT COALESCE(sum(us.bytes), 0) FROM upload_usage us
                  WHERE us.account_id = pa.id AND us.at > now() - interval '24 hours')
               + (SELECT COALESCE(sum(GREATEST(0, w.size_bytes - w.committed_offset)), 0) FROM job_files w
                  JOIN jobs wj ON wj.id = w.job_id
                  WHERE wj.dest_account_id = pa.id AND w.state IN ('downloading', 'uploading', 'verifying')) AS used
        ) u
        WHERE j.state = 'running'
          ${routeOk}
          ${near ? sql`AND j.server = ${SPLIT}` : sql``}
          -- Marked when Google itself refuses, until its next try.
          AND (pa.uploaded_24h < ${cap}
               OR pa.uploaded_24h_reset_at IS NULL
               OR pa.uploaded_24h_reset_at <= now())
          AND u.used < ${cap}::bigint
          AND EXISTS (
            SELECT 1 FROM job_files p
            WHERE p.job_id = j.id AND p.state = 'pending' AND p.paused = false
              AND p.size_bytes <= ${cap}::bigint - u.used
              ${sizeOk(sql`p.size_bytes`)}
              ${bandOk(sql`p.size_bytes`, split, cf, sql`p`)}
          )
        ORDER BY j.created_at
        LIMIT 1
      )
      UPDATE job_files SET
        state = 'downloading', claimed_by = ${this.workerId}, claim_heartbeat_at = now(),
        carried_by = ${route}, attempt = attempt + 1, started_at = COALESCE(started_at, now()), updated_at = now()
      WHERE id IN (
        -- Its files in order, read straight from idx_jf_claim (or idx_jf_claim_size)
        -- instead of sorting every waiting file.
        SELECT jf.id FROM job_files jf, pick
        WHERE jf.job_id = pick.id
          AND jf.state = 'pending' AND jf.paused = false
          AND jf.size_bytes <= pick.room
          ${sizeOk(sql`jf.size_bytes`)}
          ${bandOk(sql`jf.size_bytes`, sql`pick.split`, sql`pick.cf`, sql`jf`)}
        -- Big places take the largest files first: that is where the bytes are, and
        -- mid-size files mostly wait on per-file round trips. Others go in path order.
        ORDER BY ${order}
        LIMIT ${n}
        -- Only the file rows: locking the job and account rows too would make a claim
        -- skip everything while a finished file is counted against the account.
        FOR UPDATE OF jf SKIP LOCKED
      )
      RETURNING id, job_id, source_node_id, source_path, dest_parent_id, size_bytes,
                chunk_size, committed_offset, attempt, dest_dirs, dest_name, replaces
    `);
    return res.rows.map((row) => ({
      id: String(row.id),
      jobId: String(row.job_id),
      sourceNodeId: String(row.source_node_id),
      sourcePath: String(row.source_path),
      destParentId: row.dest_parent_id ? String(row.dest_parent_id) : null,
      sizeBytes: Number(row.size_bytes),
      chunkSize: Number(row.chunk_size ?? this.config.engine.chunkSize),
      committedOffset: Number(row.committed_offset),
      attempt: Number(row.attempt),
      destDirs: (row.dest_dirs as string[] | null) ?? [],
      destName: (row.dest_name as string | null) ?? null,
      replaces: (row.replaces as string[] | null) ?? [],
    }));
  }

  private async transferFile(file: ClaimedFile, signal: AbortSignal): Promise<void> {
    const job = await this.cachedJob(file.jobId);
    if (!job || this.pausedJobs.has(file.jobId)) {
      await this.db.update(jobFiles).set({ state: 'pending', claimedBy: null }).where(eq(jobFiles.id, file.id));
      return;
    }
    const opts = parseTransferOptions(job.options);
    let progressed = false;
    let stream: Readable | undefined;
    let pipe: PipeClient | CloudflarePipe | undefined;
    // On the Cloudflare route the bytes go only through the Worker, never through this process.
    const viaCloudflare = job.server === 'cloudflare' || (this.role.kind === 'server' && this.role.name === 'cloudflare');
    try {
      const [source, dest] = await Promise.all([
        this.connectAccount(job.sourceAccountId),
        this.connectAccount(job.destAccountId),
      ]);

      // Read fresh from the source so files queued by an older version get their date too.
      const original = await source.getMetadata(file.sourceNodeId).catch((err: Error) => {
        this.log.warn('engine', 'source metadata unavailable, original date not known', { err: err.message }, { jobFileId: file.id });
        return null;
      });

      if (!viaCloudflare && (await this.canQuick(file, source, dest))) {
        await this.quickFile(file, job, opts, source, dest, original, signal);
        return;
      }
      // Only the log: the file does not wait for it. Small files leave just their end in it.
      void this.events.append('FileStarted', { fileId: file.id, path: file.sourcePath }, job.userId).catch(() => undefined);

      const { session, committedOffset, doneFile } = await this.ensureSession(file, dest, job.destAccountId, original);
      if (doneFile) {
        await this.keepModified(file, dest, doneFile, original?.modified, signal);
        await this.trashReplaced(file, dest, doneFile.id, signal);
        await this.completeFile(file, job.userId, doneFile.id, doneFile.checksum?.value, true);
        // Finished in an earlier attempt, so this run has no checksum of its own.
        await this.maybeDeleteSource(opts, source, file, job.userId, false);
        return;
      }

      await this.db.update(jobFiles).set({ state: 'uploading', updatedAt: new Date() }).where(eq(jobFiles.id, file.id));

      const md5 = committedOffset === 0 ? createHash('md5') : null; // resume ⇒ size-only verify
      let offset = committedOffset;
      let destFileId: string | undefined;
      let destMd5: string | undefined;
      let destFile: CloudObject | undefined;
      let lastEmit = 0;
      const startedAt = Date.now();

      const pace = this.paceOf(file.jobId);
      let pieces: AsyncGenerator<Piece>;
      // MEGA to Drive: the bytes go through a worker thread, never through this one.
      const raw =
        !viaCloudflare && offset < file.sizeBytes && offset % 16 === 0 && source.rawDownload && dest.rawUploadUrl && dest.rawUploadResult && pipeAvailable()
          ? await source.rawDownload(file.sourceNodeId)
          : null;
      if (viaCloudflare && offset >= file.sizeBytes) {
        pieces = (async function* (): AsyncGenerator<Piece> {})(); // nothing left to send: finalised below
      } else if (viaCloudflare) {
        const route = this.cloudflare;
        if (!route) throw new ProviderError('unknown', 'The Cloudflare route is not set up here');
        if (offset % 16 !== 0 || !source.rawDownload || !dest.rawUploadUrl || !dest.rawUploadResult) {
          throw new ProviderError('unknown', 'Cloudflare carries only MEGA to Google Drive. Run this transfer on Hostinger, Google Cloud or Oracle Cloud.');
        }
        const src = await source.rawDownload(file.sourceNodeId);
        // On the free plan the Worker has processor time for the checksum of a small file only.
        const plan = (await route.config())?.plan ?? 'free';
        const p = (pipe = new CloudflarePipe(
          route,
          { ...src, size: file.sizeBytes },
          { start: offset, uploadUrl: dest.rawUploadUrl(session), md5: cfChecksum(plan, file.sizeBytes, committedOffset), piece: CF_PIECE_FOR[plan] },
        ));
        pieces = mapIter(timed(p.chunks(), pace.down), (c) => ({
          offset: c.offset,
          length: c.length,
          put: async (skip: number) => dest.rawUploadResult!(await p.put(c.offset, c.length, skip)),
          release: () => p.release(c.offset),
        }));
      } else if (raw) {
        const p = (pipe = new PipeClient(
          { ...raw, size: file.sizeBytes },
          { start: offset, uploadUrl: dest.rawUploadUrl!(session), md5: committedOffset === 0 },
        ));
        pieces = mapIter(timed(p.chunks(), pace.down), (c) => ({
          offset: c.offset,
          length: c.length,
          put: async (skip: number) => dest.rawUploadResult!(await p.put(c.offset, skip)),
          release: () => p.release(c.offset),
        }));
      } else {
        stream = await source.downloadStream(file.sourceNodeId, { start: offset, end: file.sizeBytes });
        // The next chunks are downloaded while this one is uploaded. One in the upload plus
        // those waiting stay within the chunks per file that the memory budget allows.
        const ahead = Math.max(1, Math.min(READ_AHEAD, this.config.engine.chunksPerFile - 1));
        let at = offset;
        pieces = mapIter(readAhead(timed(chunkStream(stream, file.chunkSize), pace.down), ahead), (buf) => {
          const o = at;
          at += buf.length;
          md5?.update(buf);
          return {
            offset: o,
            length: buf.length,
            put: (skip: number) => dest.uploadChunk(session, buf.subarray(skip), o + skip, file.sizeBytes),
            release: () => {},
          };
        });
      }

      for await (const chunk of pieces) {
        if (signal.aborted || this.pausedJobs.has(file.jobId)) {
          throw new ProviderError('network', 'aborted/paused mid-file');
        }
        // Counted against the account's daily cap as it goes (at the same time, so no wait),
        // and whether or not the send works out: Google counts every byte it receives. It
        // says "full" when there is no room for one more piece like this one.
        const next = Math.min(chunk.length, Math.max(0, file.sizeBytes - offset - chunk.length));
        const counted = this.addAccountUsage(job.destAccountId, chunk.length, next).catch(() => null);
        const result = await pace.up.run(
          // A send tried again counts again.
          () => this.sendChunk(dest, session, chunk, offset, file, signal, (b) => this.addAccountUsage(job.destAccountId, b)),
          () => chunk.length,
        );
        chunk.release();
        const usage = await counted;
        if (Date.now() - pace.savedAt > PACE_SAVE_MS) await this.savePace(file.jobId);
        offset += chunk.length;
        progressed = true;
        this.lastChunkAt = Date.now();
        this.holdUntil = 0;
        this.holds = 0;
        this.meters.get(file.jobId)?.sent.push({ at: this.lastChunkAt, bytes: chunk.length });
        this.metrics.transferBytesTotal.inc({ provider: dest.id }, chunk.length);

        if (result.done) {
          destFile = result.file;
          destFileId = result.file.id;
          destMd5 = result.file.checksum?.value;
          this.limitHits.delete(job.destAccountId);
        } else {
          // With no room for another piece, stop here and go back in line: the file keeps
          // its checkpoint and goes on by itself once old uploads drop out of the window.
          this.limitHits.delete(job.destAccountId);
          await this.checkpoint(file.id, session.sessionUri, offset);
          if (usage?.capped) {
            await this.db
              .update(jobFiles)
              .set({ state: 'pending', claimedBy: null, updatedAt: new Date() })
              .where(eq(jobFiles.id, file.id));
            await this.notifyCap(job.id, job.userId, job.destAccountId, usage.resetAt);
            return;
          }
        }

        const now = Date.now();
        if (now - lastEmit > 500 || result.done) {
          lastEmit = now;
          const bps = offset > committedOffset ? Math.round(((offset - committedOffset) / (now - startedAt)) * 1000) : 0;
          this.bus.publish({
            t: 'file.progress',
            jobId: file.jobId,
            fileId: file.id,
            committedOffset: offset,
            sizeBytes: file.sizeBytes,
            bps,
            etaSec: bps > 0 ? Math.round((file.sizeBytes - offset) / bps) : null,
            currentChunk: Math.floor(offset / file.chunkSize),
          });
        }
      }

      if (!destFileId) {
        // Zero-byte file or provider finalized without a body — finalize explicitly.
        const finalized = await dest.completeUpload(session);
        destFile = finalized;
        destFileId = finalized.id;
        destMd5 = finalized.checksum?.value;
      }

      const localMd5 = pipe ? pipe.md5 : md5?.digest('hex');
      if (localMd5 && !destMd5) {
        // The reply that carried the checksum was lost: ask for it.
        const doneId = destFileId;
        destFile = await withRetry(() => dest.verify(doneId), { signal });
        destMd5 = destFile.checksum?.value;
      }
      const matched = Boolean(localMd5 && destMd5 && localMd5 === destMd5);
      if (localMd5 && destMd5 && !matched) {
        await this.discardDamaged(file, dest, destFileId, signal);
        return;
      }
      await this.savePace(file.jobId); // before the job can be reported as finished
      const verified = true; // checksum matched, or resumed: then only the size is checked (by Drive)
      if (destFile) await this.keepModified(file, dest, destFile, original?.modified, signal);
      await this.trashReplaced(file, dest, destFileId, signal);
      await this.completeFile(file, job.userId, destFileId, localMd5 ?? destMd5, verified);
      await this.maybeDeleteSource(opts, source, file, job.userId, matched);
    } catch (err) {
      // Aborts (per-file/global pause or shutdown) requeue quietly with the checkpoint
      // intact — they are not failures. Cancellation wins over requeue.
      if (signal.aborted || this.pausedJobs.has(file.jobId)) {
        const cur = await this.db.select({ state: jobFiles.state }).from(jobFiles).where(eq(jobFiles.id, file.id)).limit(1);
        if (cur[0]?.state !== 'cancelled') {
          await this.db.update(jobFiles).set({ state: 'pending', claimedBy: null, updatedAt: new Date() }).where(eq(jobFiles.id, file.id));
        }
        return;
      }
      if (await this.hitUploadLimit(file, job, err)) return;
      if (await this.handOffFromCloudflare(file, job.userId, err)) return;
      await this.handleFileError(file, job.userId, err, progressed);
    } finally {
      stream?.destroy(); // also ends a chunk that was being read ahead
      pipe?.close();
      const p = this.pace.get(file.jobId);
      if (p && Date.now() - p.savedAt > PACE_SAVE_MS) await this.savePace(file.jobId);
    }
  }

  /** A small file that has nothing from an earlier try to resume takes the short way. */
  private async canQuick(file: ClaimedFile, source: CloudProvider, dest: CloudProvider): Promise<boolean> {
    if (file.sizeBytes <= 0 || file.sizeBytes > QUICK.maxBytes || file.committedOffset !== 0) return false;
    if (!source.rawDownload || !dest.uploadWhole || !dest.findByName) return false;
    if (file.attempt <= 1) return true;
    // An earlier try may have left a resumable upload behind: that one goes on the usual way.
    const open = await this.db
      .select({ id: uploadSessions.id })
      .from(uploadSessions)
      .where(and(eq(uploadSessions.jobFileId, file.id), eq(uploadSessions.state, 'open')))
      .limit(1);
    return open.length === 0;
  }

  /**
   * The short way: one download, one upload that carries name, folder and date, and one
   * database write. A failure goes to the same handling as any other file.
   */
  private async quickFile(
    file: ClaimedFile,
    job: { id: string; userId: string; destAccountId: string },
    opts: TransferOptions,
    source: CloudProvider,
    dest: CloudProvider,
    original: CloudObject | null,
    signal: AbortSignal,
  ): Promise<void> {
    // Counted against the daily cap before anything moves, so the cap is never passed.
    const room = await this.reserveUpload(job.destAccountId, file.sizeBytes);
    if (!room.ok) {
      await this.db
        .update(jobFiles)
        .set({ state: 'pending', claimedBy: null, attempt: Math.max(0, file.attempt - 1), updatedAt: new Date() })
        .where(eq(jobFiles.id, file.id));
      await this.notifyCap(job.id, job.userId, job.destAccountId, room.resetAt);
      return;
    }
    const pace = this.paceOf(file.jobId);
    const { body, md5 } = await pace.down.run(
      // Each try asks for a fresh address: an old one may have expired.
      () => withRetry(async () => fetchWhole(await source.rawDownload!(file.sourceNodeId), file.sizeBytes, signal), { signal }),
      (r) => r.body.length,
    );

    const name = file.destName ?? (original?.name || basename(file.sourcePath));
    const rootId = file.destParentId ?? 'root';
    // A send whose answer was lost may have arrived: before sending again, look.
    let look = file.attempt > 1;
    let sends = 0;
    const send = async (): Promise<CloudObject> => {
      const parentId = await this.folders.ensure(dest, job.destAccountId, rootId, file.destDirs);
      if (look) {
        const there = (await dest.findByName!(parentId, name)).find((f) => f.size === file.sizeBytes && f.checksum?.value === md5);
        if (there) return there;
      }
      look = true;
      // The first send was counted above; each one after it counts again.
      if (sends++ > 0) await this.addAccountUsage(job.destAccountId, file.sizeBytes);
      return dest.uploadWhole!({ name, parentId, size: file.sizeBytes, modified: original?.modified }, body);
    };
    const done = await pace.up.run(
      () =>
        withRetry(send, { signal }).catch((err: unknown) => {
          // The folder was removed while the job ran: look again and recreate it once.
          if (!isMissing(err)) throw err;
          this.folders.forget();
          return withRetry(send, { signal }).catch((again: unknown) => {
            if (!isMissing(again)) throw again;
            throw new ProviderError('not_found', `Destination folder not found: ${again.message}`, { cause: again });
          });
        }),
      () => file.sizeBytes,
    );

    if (done.checksum?.value && done.checksum.value !== md5) {
      await this.discardDamaged(file, dest, done.id, signal);
      return;
    }
    this.lastChunkAt = Date.now();
    this.holdUntil = 0;
    this.holds = 0;
    this.limitHits.delete(job.destAccountId);
    this.meters.get(file.jobId)?.sent.push({ at: this.lastChunkAt, bytes: file.sizeBytes });
    this.metrics.transferBytesTotal.inc({ provider: dest.id }, file.sizeBytes);

    await this.keepModified(file, dest, done, original?.modified, signal);
    await this.trashReplaced(file, dest, done.id, signal);
    const usage = await this.finishQuick(file, job.destAccountId, done.id, md5);
    this.outageWaits.delete(file.id);
    this.bus.publish({ t: 'file.state', jobId: file.jobId, fileId: file.id, state: 'completed', attempt: file.attempt });
    void this.events.append('FileCompleted', { fileId: file.id, path: file.sourcePath, verified: true }, job.userId).catch(() => undefined);
    void this.maybeFinishJob(file.jobId, job.userId).catch((err: Error) =>
      this.log.warn('engine', 'could not check whether the job is finished', { err: err.message }, { jobId: file.jobId }),
    );
    if (usage.capped) await this.notifyCap(job.id, job.userId, job.destAccountId, usage.resetAt);
    await this.maybeDeleteSource(opts, source, file, job.userId, true);
  }

  /** Marks a short-way file done, adds it to its job, and counts it against the account, in one go. */
  private async finishQuick(
    file: ClaimedFile,
    accountId: string,
    destFileId: string,
    md5: string,
  ): Promise<{ capped: boolean; resetAt: Date | null }> {
    const bytes = file.sizeBytes;
    const res = await this.db.execute(sql`
      WITH f AS (
        UPDATE job_files SET state = 'completed', error = NULL, dest_file_id = ${destFileId}, aux_md5_hex = ${md5},
          verified = true, claimed_by = NULL, committed_offset = ${bytes}::bigint, finished_at = now(), updated_at = now()
        WHERE id = ${file.id}
        RETURNING job_id, ${bytes}::bigint - ${file.committedOffset}::bigint AS moved
      ), j AS (
        UPDATE jobs SET completed_files = completed_files + 1,
          transferred_bytes = GREATEST(0, transferred_bytes + (SELECT moved FROM f)), updated_at = now()
        WHERE id IN (SELECT job_id FROM f)
      ), ${this.usageTail(accountId, 0)}
    `);
    return this.usageResult(res.rows[0]);
  }

  /**
   * The rest of a statement that counts `bytes` into an account: a row in upload_usage, and the
   * account's last 24 hours (a true rolling window) with, when that reaches the cap, the time it
   * falls back to 95% of it as the old uploads drop out of the window. Follows "WITH ... (" CTEs.
   */
  private usageTail(accountId: string, bytes: number, need = 0): SQL {
    const cap = this.config.engine.destDailyCapBytes;
    return sql`ins AS (
        INSERT INTO upload_usage (account_id, bytes)
        SELECT ${accountId}, ${bytes}::bigint WHERE ${bytes}::bigint > 0 RETURNING bytes
      ), r AS (
        SELECT (SELECT COALESCE(sum(u.bytes), 0) FROM upload_usage u
                WHERE u.account_id = ${accountId} AND u.at > now() - interval '24 hours')
             + (SELECT COALESCE(sum(bytes), 0) FROM ins) AS used
      )
      UPDATE provider_accounts SET
        uploaded_24h = r.used,
        uploaded_24h_reset_at = CASE WHEN r.used + ${need}::bigint < ${cap}::bigint THEN NULL ELSE COALESCE((
          SELECT x.at + interval '24 hours' FROM (
            SELECT u.at, sum(u.bytes) OVER (ORDER BY u.at) AS cum FROM upload_usage u
            WHERE u.account_id = ${accountId} AND u.at > now() - interval '24 hours'
          ) x WHERE x.cum >= r.used + ${need}::bigint - ${Math.round(cap * 0.95)}::bigint ORDER BY x.at LIMIT 1
        ), now() + interval '1 hour') END
      FROM r
      WHERE id = ${accountId}
      RETURNING uploaded_24h AS uploaded, uploaded_24h_reset_at AS reset_at`;
  }

  /**
   * Takes room for `bytes` in the account's last 24 hours before they are sent, only if
   * they fit under the cap: one statement, so nothing is sent that would pass it. Two
   * files asking at the same moment can each see the other's piece missing, by one piece
   * at most each. Refused, the account shows when enough falls out of the window.
   */
  private async reserveUpload(accountId: string, bytes: number): Promise<{ ok: boolean; resetAt: Date | null }> {
    const cap = this.config.engine.destDailyCapBytes;
    const res = await this.db.execute(sql`
      WITH r AS (
        SELECT COALESCE(sum(u.bytes), 0) AS used FROM upload_usage u
        WHERE u.account_id = ${accountId} AND u.at > now() - interval '24 hours'
      ), ins AS (
        INSERT INTO upload_usage (account_id, bytes)
        SELECT ${accountId}, ${bytes}::bigint FROM r WHERE r.used + ${bytes}::bigint <= ${cap}::bigint
        RETURNING bytes
      )
      SELECT (SELECT count(*) FROM ins)::int AS took
    `);
    if (Number(res.rows[0]?.took ?? 0) > 0) return { ok: true, resetAt: null };
    const marked = await this.db.execute(sql`WITH ${this.usageTail(accountId, 0, bytes)}`);
    const row = marked.rows[0];
    return { ok: false, resetAt: row?.reset_at ? new Date(row.reset_at as string) : null };
  }

  private usageResult(row: Record<string, unknown> | undefined, need = 0): { capped: boolean; resetAt: Date | null } {
    if (!row) return { capped: false, resetAt: null };
    const resetAt = row.reset_at ? new Date(row.reset_at as string) : null;
    const capped = Number(row.uploaded) + need >= this.config.engine.destDailyCapBytes && resetAt !== null && resetAt.getTime() > Date.now();
    return { capped, resetAt };
  }

  /**
   * Add bytes to a destination account's rolling 24h upload counter and report
   * whether it has now reached the daily cap, or (with `need`) has no room left for that
   * many more bytes. The window is the last 24 hours, rolling.
   */
  private async addAccountUsage(
    accountId: string,
    bytes: number,
    need = 0,
  ): Promise<{ capped: boolean; resetAt: Date | null }> {
    const res = await this.db.execute(sql`WITH ${this.usageTail(accountId, bytes, need)}`);
    return this.usageResult(res.rows[0], need);
  }


  /**
   * Drive refused an upload because of the account's limit. The file goes back in line without
   * using up an attempt: it is not the file's fault. Refused again and again, the account is
   * marked as at its daily limit: its transfers wait (on screen with the time they try again),
   * the Google machine may sleep, and the Oracle machine wakes it when that time comes. If
   * Google still refuses then, the account waits another LIMIT_RETRY_MS.
   */
  private async hitUploadLimit(
    file: ClaimedFile,
    job: { id: string; userId: string; destAccountId: string },
    err: unknown,
  ): Promise<boolean> {
    if (!isUploadLimit(err)) return false;
    const now = Date.now();
    const hits = this.limitHits.get(job.destAccountId) ?? { first: now, n: 0 };
    hits.n++;
    this.limitHits.set(job.destAccountId, hits);
    await this.db
      .update(jobFiles)
      .set({ state: 'pending', claimedBy: null, error: (err as Error).message, attempt: Math.max(0, file.attempt - 1), updatedAt: new Date() })
      .where(eq(jobFiles.id, file.id));
    if (hits.n < LIMIT_HITS || now - hits.first < LIMIT_SPAN_MS) {
      // A short pause before the next file: the refusal may pass in a moment.
      if (now >= this.holdUntil) this.holdUntil = now + Math.min(HOLD_MAX_MS, HOLD_BASE_MS * 2 ** Math.min(hits.n, 6));
      return true;
    }
    this.limitHits.delete(job.destAccountId);
    const res = await this.db.execute(sql`
      UPDATE provider_accounts SET
        uploaded_24h = GREATEST(uploaded_24h, ${LIMIT_FULL_BYTES}::bigint),
        uploaded_24h_reset_at = now() + make_interval(secs => ${LIMIT_RETRY_MS / 1000})
      WHERE id = ${job.destAccountId}
      RETURNING uploaded_24h_reset_at AS reset_at
    `);
    const resetAt = res.rows[0]?.reset_at ? new Date(res.rows[0].reset_at as string) : null;
    this.log.warn(
      'engine',
      'Google refuses uploads to this account (its daily upload limit), waiting before trying again',
      { triesAgainAt: resetAt?.toISOString(), err: (err as Error).message.slice(0, 200) },
      { jobId: job.id },
    );
    await this.notifyCap(job.id, job.userId, job.destAccountId, resetAt);
    return true;
  }

  /**
   * A limit of Cloudflare's was reached. Trying the same file there again mostly fails the same
   * way, so it goes back in line without using up an attempt: in a transfer split between the
   * routes Oracle takes it (see cpuHit in the claim). Once the route has stopped for the day
   * nothing new is taken here, and a transfer of Cloudflare's own goes to another server (worker.ts).
   */
  private async handOffFromCloudflare(file: ClaimedFile, userId: string, err: unknown): Promise<boolean> {
    if (this.role.kind !== 'server' || this.role.name !== 'cloudflare') return false;
    if (!(err instanceof CloudflareLimitError)) return false;
    const stop = await this.cloudflare?.stopped();
    if (stop && !this.draining) {
      this.draining = true;
      this.log.warn('engine', 'Cloudflare route stopped for today, the other routes go on', { ...stop }, { jobId: file.jobId });
      await this.events.append('CloudflareLimitReached', { jobId: file.jobId, ...stop }, userId); // one notice, in the bell
    }
    const res = await this.db.execute(sql`
      UPDATE job_files SET state = 'pending', claimed_by = NULL, error = ${err.message},
        attempt = GREATEST(0, attempt - 1), updated_at = now()
      WHERE id = ${file.id} AND job_id IN (SELECT id FROM jobs WHERE server IN (${SPLIT}, 'cloudflare'))
      RETURNING id
    `);
    if (res.rows.length === 0) return false;
    this.log.info('engine', 'Cloudflare refused a file at its limit: it goes back in line', { file: file.sourcePath, err: err.message }, { jobId: file.jobId });
    return true;
  }

  /** Notify (at most twice an hour per account) that uploads paused at the daily cap. */
  private async notifyCap(jobId: string, userId: string, accountId: string, resetAt: Date | null): Promise<void> {
    const last = this.capNotified.get(accountId) ?? 0;
    if (Date.now() - last < 30 * 60 * 1000) return;
    this.capNotified.set(accountId, Date.now());
    const capGb = Math.round(this.config.engine.destDailyCapBytes / 1_000_000_000);
    this.log.warn(
      'engine',
      'destination daily cap reached, pausing its uploads until the window resets',
      { capGb, resumesAt: resetAt?.toISOString() },
      { jobId },
    );
    await this.events.append('ProviderQuotaHit', { jobId, accountId, capGb, resumesAt: resetAt?.toISOString() }, userId);
  }

  /** For move jobs: delete the source file, only when the checksum proved the copy is identical. */
  private async maybeDeleteSource(
    opts: TransferOptions,
    source: CloudProvider,
    file: ClaimedFile,
    userId: string,
    checksumMatched: boolean,
  ): Promise<void> {
    if (opts.operation !== 'move') return;
    if (!checksumMatched) {
      this.log.warn('engine', 'move: source kept, the copy was checked by size only (resumed, or carried without a checksum)', { path: file.sourcePath }, { jobId: file.jobId, jobFileId: file.id });
      return;
    }
    try {
      await source.delete(file.sourceNodeId);
      this.log.info('engine', 'move: source deleted after transfer', { path: file.sourcePath }, { jobFileId: file.id });
      await this.events.append('FileSkipped', { fileId: file.id, path: file.sourcePath, moved: true }, userId);
    } catch (err) {
      // The copy already succeeded; a failed source delete must not fail the file.
      this.log.warn('engine', 'move: source delete failed (copy kept)', { err: (err as Error).message }, { jobFileId: file.id });
    }
  }

  /**
   * Make sure the finished file carries the source's original date. Normally the upload
   * session already set it and this does nothing. It corrects files whose session was
   * opened without a date (before this was supported) and then resumed.
   * The upload itself succeeded, so a failure here is logged and does not fail the file.
   */
  private async keepModified(
    file: ClaimedFile,
    dest: CloudProvider,
    uploaded: { id: string; modified?: Date },
    wanted: Date | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (!wanted || !dest.setModified) return;
    if (uploaded.modified && Math.abs(uploaded.modified.getTime() - wanted.getTime()) < 1000) return;
    try {
      await withRetry(() => dest.setModified!(uploaded.id, wanted), { signal });
    } catch (err) {
      this.log.warn(
        'engine',
        'original modified date could not be set',
        { path: file.sourcePath, destFileId: uploaded.id, wanted: wanted.toISOString(), err: (err as Error).message },
        { jobId: file.jobId, jobFileId: file.id },
      );
    }
  }

  /**
   * Overwrite: only after the new file has arrived, move the old ones to the trash.
   * The ids were fixed when the job was planned, so files of this job are never touched.
   */
  private async trashReplaced(file: ClaimedFile, dest: CloudProvider, newId: string, signal: AbortSignal): Promise<void> {
    for (const id of file.replaces) {
      if (id === newId) continue;
      try {
        await withRetry(() => dest.delete(id), { signal });
      } catch (err) {
        this.log.warn(
          'engine',
          'overwrite: old copy could not be moved to trash, both are kept',
          { path: file.sourcePath, oldFileId: id, err: (err as Error).message },
          { jobId: file.jobId, jobFileId: file.id },
        );
      }
    }
  }

  /**
   * Send one chunk, retrying. After a lost connection the destination is asked how much
   * it already holds, and only the rest is sent. The same when it took only part of a chunk.
   */
  private async sendChunk(
    dest: CloudProvider,
    session: UploadSession,
    chunk: Piece,
    offset: number,
    file: ClaimedFile,
    signal: AbortSignal,
    countAgain: (bytes: number) => Promise<unknown> = async () => undefined,
  ): Promise<ChunkResult> {
    let sent = 0;
    let unsure = false;
    let puts = 0;
    const take = (committed: number) => {
      if (committed < offset || committed > offset + chunk.length) {
        // Outside this chunk: the stream cannot go back, so reopen the file at the real offset.
        throw new ProviderError('session_moved', `destination holds ${committed} bytes, expected ${offset}`);
      }
      sent = committed - offset;
    };
    return withRetry(
      async () => {
        for (;;) {
          if (unsure) {
            const probe = await dest.probeUpload(session, file.sizeBytes);
            if (probe.status === 'completed' && probe.file) return { done: true, file: probe.file };
            if (probe.status === 'expired') throw new ProviderError('session_expired', 'upload session expired');
            take(probe.committedOffset);
            unsure = false;
            if (sent === chunk.length) return { done: false, committedOffset: offset + sent };
          }
          const before = sent;
          // The first send was counted before; one tried again counts what it sends again.
          if (puts++ > 0) await countAgain(chunk.length - sent);
          unsure = true;
          const result = await chunk.put(sent);
          if (result.done) return result;
          take(result.committedOffset);
          unsure = false;
          if (sent === chunk.length) return result;
          if (sent <= before) throw new ProviderError('server', 'destination accepted no data');
        }
      },
      {
        signal,
        onRetry: (err, attempt, delay) => {
          this.metrics.retriesTotal.inc({ provider: dest.id, code: err.code });
          this.log.warn('retry', 'chunk upload retry', { code: err.code, attempt, delay }, { jobFileId: file.id });
        },
      },
    );
  }

  /** The copy differs from what was read: throw it away and start over, or fail the file. */
  private async discardDamaged(file: ClaimedFile, dest: CloudProvider, destFileId: string, signal: AbortSignal): Promise<void> {
    const message = 'Checksum mismatch: the copy differs from the source';
    this.log.error('engine', message, { path: file.sourcePath, destFileId }, { jobId: file.jobId, jobFileId: file.id });
    await this.db.update(uploadSessions).set({ state: 'aborted' }).where(eq(uploadSessions.jobFileId, file.id));
    await this.setOffset(file.id, 0);
    await withRetry(() => dest.delete(destFileId), { signal }).catch((err: Error) =>
      this.log.warn('engine', 'damaged copy could not be moved to trash', { destFileId, err: err.message }, { jobFileId: file.id }),
    );
    if (file.attempt >= MAX_FILE_ATTEMPTS) throw new ProviderError('unknown', message);
    await this.db
      .update(jobFiles)
      .set({ state: 'pending', claimedBy: null, error: message, updatedAt: new Date() })
      .where(eq(jobFiles.id, file.id));
  }

  /** Find/probe an existing open session or create a new one. */
  private async ensureSession(
    file: ClaimedFile,
    dest: CloudProvider,
    destAccountId: string,
    original: CloudObject | null,
  ): Promise<{ session: { sessionUri: string }; committedOffset: number; doneFile?: CloudObject }> {
    const existing = await this.db
      .select()
      .from(uploadSessions)
      .where(and(eq(uploadSessions.jobFileId, file.id), eq(uploadSessions.state, 'open')))
      .limit(1);

    // Set when Google refuses even to say how far an old session got (403 "User rate limit
    // exceeded"). A session opened at the daily limit can stay refused after the limit is gone,
    // so a fresh one is tried: only if Google refuses that too is the account really at its limit,
    // and then the old session is kept for the next try.
    let refusedSession: string | null = null;
    if (existing[0]) {
      const session = { sessionUri: existing[0].sessionUri };
      // No connection is not an expired session: keep the checkpoint and try again later.
      const probe = await withRetry(() => dest.probeUpload(session, file.sizeBytes)).catch((err: unknown) => {
        if (isUploadLimit(err)) return 'refused' as const;
        if (err instanceof ProviderError && err.retryable) throw err;
        return null;
      });
      if (probe === 'refused') {
        refusedSession = existing[0].id;
      } else if (probe?.status === 'open') {
        if (probe.committedOffset !== file.committedOffset) {
          await this.setOffset(file.id, probe.committedOffset);
        }
        return { session, committedOffset: probe.committedOffset };
      }
      if (probe !== 'refused' && probe?.status === 'completed' && probe.file) {
        await this.db.update(uploadSessions).set({ state: 'completed' }).where(eq(uploadSessions.id, existing[0].id));
        return { session, committedOffset: file.sizeBytes, doneFile: probe.file };
      }
      // expired
      if (probe !== 'refused') await this.db.update(uploadSessions).set({ state: 'expired' }).where(eq(uploadSessions.id, existing[0].id));
    }

    // The source's own name: a name containing '/' would be cut short by basename().
    const name = file.destName ?? (original?.name || basename(file.sourcePath));
    const rootId = file.destParentId ?? 'root';
    const open = async () => {
      const parentId = await this.folders.ensure(dest, destAccountId, rootId, file.destDirs);
      return dest.createUpload({ name, parentId, size: file.sizeBytes, modified: original?.modified });
    };
    const session = await withRetry(open).catch((err: unknown) => {
      // The folder was removed while the job ran: look again and recreate it once.
      if (!isMissing(err)) throw err;
      this.folders.forget();
      return withRetry(open).catch((again: unknown) => {
        // Still missing: the chosen folder itself is gone. Fail the file instead of retrying forever.
        if (!isMissing(again)) throw again;
        throw new ProviderError('not_found', `Destination folder not found: ${again.message}`, { cause: again });
      });
    });
    if (refusedSession !== null) {
      await this.db.update(uploadSessions).set({ state: 'expired' }).where(eq(uploadSessions.id, refusedSession));
      this.log.warn('engine', 'Google refused an old upload session but took a new one: the file starts again', { path: file.sourcePath }, { jobId: file.jobId, jobFileId: file.id });
    }
    await this.db.insert(uploadSessions).values({
      jobFileId: file.id,
      providerId: dest.id,
      sessionUri: session.sessionUri,
      state: 'open',
      lastOffset: 0,
      expiresAt: session.expiresAt ? new Date(session.expiresAt) : null,
    });
    await this.setOffset(file.id, 0);
    return { session, committedOffset: 0 };
  }

  private async checkpoint(fileId: string, sessionUri: string, offset: number): Promise<void> {
    await this.setOffset(fileId, offset);
    await this.db.update(uploadSessions).set({ lastOffset: offset, updatedAt: new Date() }).where(eq(uploadSessions.sessionUri, sessionUri));
  }

  /** The job's total always moves together with its files, also back when a file starts over. */
  private async setOffset(fileId: string, offset: number): Promise<void> {
    await this.db.execute(sql`
      WITH old AS (SELECT id, job_id, committed_offset AS was FROM job_files WHERE id = ${fileId} FOR UPDATE),
      moved AS (
        UPDATE job_files f SET committed_offset = ${offset}::bigint, claim_heartbeat_at = now(), updated_at = now()
        FROM old WHERE f.id = old.id
      )
      UPDATE jobs j SET transferred_bytes = GREATEST(0, j.transferred_bytes + ${offset}::bigint - old.was), updated_at = now()
      FROM old WHERE j.id = old.job_id
    `);
  }

  private async completeFile(file: ClaimedFile, userId: string, destFileId?: string, md5?: string, verified?: boolean): Promise<void> {
    this.outageWaits.delete(file.id);
    await this.setOffset(file.id, file.sizeBytes);
    await this.db
      .update(jobFiles)
      .set({
        state: 'completed',
        error: null,
        destFileId: destFileId ?? null,
        auxMd5Hex: md5 ?? null,
        verified: verified ?? null,
        claimedBy: null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(jobFiles.id, file.id));
    await this.db
      .update(jobs)
      .set({ completedFiles: sql`${jobs.completedFiles} + 1`, updatedAt: new Date() })
      .where(eq(jobs.id, file.jobId));
    await this.db.update(uploadSessions).set({ state: 'completed' }).where(eq(uploadSessions.jobFileId, file.id));
    this.bus.publish({ t: 'file.state', jobId: file.jobId, fileId: file.id, state: 'completed', attempt: file.attempt });
    await this.events.append('FileCompleted', { fileId: file.id, path: file.sourcePath, verified }, userId);
    await this.maybeFinishJob(file.jobId, userId);
  }

  private async handleFileError(file: ClaimedFile, userId: string, err: unknown, progressed: boolean): Promise<void> {
    const pe = err instanceof ProviderError ? err : null;
    const message = (err as Error)?.message ?? String(err);
    if (pe) this.metrics.providerErrorsTotal.inc({ provider: 'engine', code: pe.code });

    // Session expired mid-stream → restart this file from scratch.
    if (pe?.code === 'session_expired' && file.attempt < MAX_RESTARTS) {
      await this.db.update(uploadSessions).set({ state: 'expired' }).where(eq(uploadSessions.jobFileId, file.id));
      await this.setOffset(file.id, 0);
      await this.db.update(jobFiles).set({ state: 'pending', claimedBy: null, error: message }).where(eq(jobFiles.id, file.id));
      return;
    }

    // The destination holds less or more than we counted: resume from what it really has.
    if (pe?.code === 'session_moved') {
      await this.db.update(jobFiles).set({ state: 'pending', claimedBy: null, error: message, updatedAt: new Date() }).where(eq(jobFiles.id, file.id));
      return;
    }

    const retryable = pe?.retryable ?? false;
    if (retryable && (await this.waitOutOutage(file, pe!, progressed))) return;
    if (retryable && file.attempt < MAX_FILE_ATTEMPTS) {
      await this.db.update(jobFiles).set({ state: 'pending', claimedBy: null, error: message, updatedAt: new Date() }).where(eq(jobFiles.id, file.id));
      await this.events.append('RetryScheduled', { fileId: file.id, attempt: file.attempt, code: pe?.code }, userId);
      this.log.warn('engine', 'file will retry', { attempt: file.attempt, code: pe?.code, err: message }, { jobFileId: file.id });
      return;
    }

    await this.db.update(jobFiles).set({ state: 'failed', claimedBy: null, error: message, finishedAt: new Date() }).where(eq(jobFiles.id, file.id));
    await this.db.update(jobs).set({ failedFiles: sql`${jobs.failedFiles} + 1`, updatedAt: new Date() }).where(eq(jobs.id, file.jobId));
    this.bus.publish({ t: 'file.state', jobId: file.jobId, fileId: file.id, state: 'failed', attempt: file.attempt, error: message });
    await this.events.append('FileFailed', { fileId: file.id, path: file.sourcePath, error: message }, userId);
    this.log.error('engine', 'file failed', { err: message, code: pe?.code }, { jobFileId: file.id });
    await this.maybeFinishJob(file.jobId, userId);
  }

  /**
   * A lost connection or a used-up provider quota says nothing about the file, so it must not
   * use up the file's attempts: otherwise a short outage would fail every file in the queue.
   * Requeues the file, and stops starting new ones for a growing while (5 s to 5 min).
   * Returns false when the trouble looks specific to this file.
   */
  private async waitOutOutage(file: ClaimedFile, err: ProviderError, progressed: boolean): Promise<boolean> {
    const now = Date.now();
    const othersFine = err.code !== 'quota_exceeded' && now - this.lastChunkAt < HEALTHY_WINDOW_MS;
    if (othersFine && !progressed) return false;
    const waits = progressed ? 0 : (this.outageWaits.get(file.id) ?? 0);
    if (waits >= MAX_OUTAGE_WAITS) return false;
    this.outageWaits.set(file.id, waits + 1);
    if (!othersFine && now >= this.holdUntil) {
      const delay = Math.min(HOLD_MAX_MS, HOLD_BASE_MS * 2 ** Math.min(this.holds++, 10));
      this.holdUntil = now + delay;
      this.log.warn('engine', 'no connection or quota used up, waiting before the next try', { code: err.code, delayMs: delay, err: err.message }, { jobId: file.jobId });
    }
    await this.db
      .update(jobFiles)
      .set({ state: 'pending', claimedBy: null, error: err.message, attempt: Math.max(0, file.attempt - 1), updatedAt: new Date() })
      .where(eq(jobFiles.id, file.id));
    return true;
  }

  private async maybeFinishJob(jobId: string, userId: string): Promise<void> {
    // Runs after every file: one unfinished file is enough to know, no need to count them all.
    const remaining = await this.db
      .select({ id: jobFiles.id })
      .from(jobFiles)
      .where(and(eq(jobFiles.jobId, jobId), inArray(jobFiles.state, ['pending', 'downloading', 'uploading', 'verifying'])))
      .limit(1);
    if (remaining.length > 0) return;

    const failed = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(jobFiles)
      .where(and(eq(jobFiles.jobId, jobId), eq(jobFiles.state, 'failed')));
    const finalState = (failed[0]?.n ?? 0) > 0 ? 'failed' : 'completed';
    const ended = await this.db
      .update(jobs)
      .set({ state: finalState, finishedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(jobs.id, jobId), notInArray(jobs.state, ['cancelled', 'completed', 'failed'])))
      .returning({ id: jobs.id });
    if (ended.length === 0) return;
    this.publishJobState(jobId, finalState);
    await this.events.append(finalState === 'completed' ? 'JobCompleted' : 'JobFailed', { jobId }, userId);
    void this.dateFolders(jobId);
  }

  // ── helpers ──────────────────────────────────────────────────────────────────

  private async connectAccount(accountId: string): Promise<CloudProvider> {
    // The registry keeps the connection; the row is only read again now and then.
    let hit = this.accountCache.get(accountId);
    if (!hit || Date.now() - hit.at > ACCOUNT_CACHE_MS) {
      const row = (async () => {
        const rows = await this.db
          .select({ id: providerAccounts.id, providerId: providerAccounts.providerId, authBlob: providerAccounts.authBlob })
          .from(providerAccounts)
          .where(eq(providerAccounts.id, accountId))
          .limit(1);
        if (!rows[0]) throw new Error(`account ${accountId} not found`);
        return rows[0] as AccountRow;
      })();
      hit = { at: Date.now(), row };
      this.accountCache.set(accountId, hit);
      row.catch(() => this.accountCache.delete(accountId));
    }
    return this.registry.connect(await hit.row);
  }

  /** The job as read at most a few seconds ago: many files of one job start every second. */
  private cachedJob(jobId: string): ReturnType<TransferEngine['getJob']> {
    const hit = this.jobCache.get(jobId);
    if (hit && Date.now() - hit.at < JOB_CACHE_MS) return hit.job;
    const job = this.getJob(jobId);
    this.jobCache.set(jobId, { at: Date.now(), job });
    job.catch(() => this.jobCache.delete(jobId));
    if (this.jobCache.size > 100) for (const [id, e] of this.jobCache) if (Date.now() - e.at > JOB_CACHE_MS) this.jobCache.delete(id);
    return job;
  }

  private async getJob(jobId: string) {
    const rows = await this.db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
    return rows[0] ?? null;
  }

  private async setJobState(jobId: string, state: (typeof jobs.state.enumValues)[number]): Promise<void> {
    // Cancelled is final: a job cancelled while it was being prepared must not start after all.
    await this.db.update(jobs).set({ state, updatedAt: new Date() }).where(and(eq(jobs.id, jobId), ne(jobs.state, 'cancelled')));
  }

  private async failJob(jobId: string, error: string): Promise<void> {
    await this.db.update(jobs).set({ state: 'failed', error, finishedAt: new Date(), updatedAt: new Date() }).where(eq(jobs.id, jobId));
    this.publishJobState(jobId, 'failed', error);
  }

  private publishJobState(jobId: string, state: JobState, error?: string): void {
    this.bus.publish({ t: 'job.state', jobId, state, error });
  }
}

/** Drive's adapter reports every 404 as session_expired, also for a missing folder. */
function isMissing(err: unknown): err is ProviderError {
  return err instanceof ProviderError && (err.code === 'not_found' || err.code === 'session_expired');
}

/** Drive turned an upload away because the account may upload no more for now. */
function isUploadLimit(err: unknown): boolean {
  if (!(err instanceof ProviderError) || (err.code !== 'rate_limited' && err.code !== 'quota_exceeded')) return false;
  return (
    /^Drive (createUpload|upload|uploadChunk|probeUpload) failed/.test(err.message) &&
    /userRateLimitExceeded|uploadLimitExceeded|dailyLimitExceeded/i.test(err.message)
  );
}

interface ClaimedFile {
  id: string;
  jobId: string;
  sourceNodeId: string;
  sourcePath: string;
  destParentId: string | null;
  sizeBytes: number;
  chunkSize: number;
  committedOffset: number;
  attempt: number;
  destDirs: string[];
  destName: string | null;
  replaces: string[];
}
