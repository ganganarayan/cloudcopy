import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  allUnits,
  api,
  formatBytes,
  formatDay,
  formatDuration,
  formatIST,
  formatMoney,
  formatSpeed,
  PROVIDER_NAMES,
  SERVER_NAMES,
  type Account,
  type CapInfo,
  type ConflictAction,
  type Job,
  type JobFile,
  type RouteBill,
  type RouteCard,
  type RouteRuns,
} from './api.js';

const ACTIVE = new Set(['queued', 'preparing', 'scanning', 'planning', 'running', 'retrying', 'paused']);
export const isActive = (j: Job) => ACTIVE.has(j.state);

export interface FileProgress {
  committedOffset: number;
  sizeBytes: number;
  bps: number;
  etaSec: number | null;
}

interface Shared {
  accounts: Account[];
  fileProgress: Map<string, FileProgress>;
  /** Grows with every finished file. */
  filesVersion: number;
  onChanged: () => void;
  onError: (message: string) => void;
}

const CHOICES: [ConflictAction, string][] = [
  ['skip', 'Skip'],
  ['replace', 'Replace'],
  ['rename', 'Keep both'],
];

const took = (j: Job) => {
  if (!j.startedAt) return 0;
  const end = j.finishedAt && !isActive(j) ? Date.parse(j.finishedAt) : Date.now();
  return Math.max(0, (end - Date.parse(j.startedAt)) / 1000);
};
const cloudOf = (accounts: Account[], id: string) => PROVIDER_NAMES[accounts.find((a) => a.id === id)?.providerId ?? ''] ?? 'Cloud';
const route = (accounts: Account[], j: Job) =>
  `${cloudOf(accounts, j.sourceAccountId)} → ${cloudOf(accounts, j.destAccountId)}${j.destFolderPath ? `: ${j.destFolderPath}` : ''}`;

/** Runs an action, then refreshes. Errors are shown, never lost. */
const runner = (s: Shared) => (work: Promise<unknown>) => void work.then(s.onChanged, (e: Error) => s.onError(e.message));

// ── Pause and resume ────────────────────────────────────────────────────────────

/** Jobs that can be paused now. Ones still listing their files finish that first. */
const pausable = (j: Job) => j.state === 'running' || j.state === 'retrying';

/**
 * Pause all and Resume all. A paused transfer keeps every copied file, and each file
 * half-way through keeps its place: it goes on from there when resumed.
 */
export function PauseAll({ jobs, ...shared }: Shared & { jobs: Job[] }) {
  const run = runner(shared);
  const toPause = jobs.filter(pausable);
  const toResume = jobs.filter((j) => j.state === 'paused');
  const all = (list: Job[], action: 'pause' | 'resume') => run(Promise.all(list.map((j) => api.jobAction(j.id, action))));
  // With one transfer its own buttons are enough.
  if (jobs.length < 2 || (toPause.length === 0 && toResume.length === 0)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {toPause.length > 0 && <Btn label={`Pause all (${toPause.length})`} onClick={() => all(toPause, 'pause')} />}
      {toResume.length > 0 && <Btn label={`Resume all (${toResume.length})`} onClick={() => all(toResume, 'resume')} />}
    </div>
  );
}

/** A short list of the transfers in progress, for the Transfers page. */
export function ActiveStrip({ jobs, onOpen, ...shared }: Shared & { jobs: Job[]; onOpen: () => void }) {
  const run = runner(shared);
  const current = jobs.filter(isActive).reverse();
  if (current.length === 0) return null;
  return (
    <section aria-labelledby="active-strip" className="border border-slate-700 rounded-lg p-4 bg-slate-900/40 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="active-strip" className="text-sm font-semibold text-slate-400 uppercase">
          In progress
        </h2>
        <div className="flex items-center gap-2">
          <PauseAll jobs={current} {...shared} />
          <button className="text-xs underline text-slate-300" onClick={onOpen}>
            See Current Transfers
          </button>
        </div>
      </div>
      <ul className="space-y-2">
        {current.map((j) => {
          const pct = j.totalBytes > 0 ? Math.min(100, (j.transferredBytes / j.totalBytes) * 100) : 0;
          const [text, color] = stateText(j, true);
          return (
            <li key={j.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span className="min-w-0 flex-1 truncate">{j.name}</span>
              <span className="tabular-nums text-slate-400">{Math.floor(pct)}%</span>
              <span className="tabular-nums text-slate-400">{formatSpeed(j.speedBps)[0]}</span>
              <span className={`text-xs px-2 py-0.5 rounded ${color}`}>{text}</span>
              {pausable(j) && <Btn label="Pause" onClick={() => run(api.jobAction(j.id, 'pause'))} />}
              {j.state === 'paused' && <Btn label="Resume" onClick={() => run(api.jobAction(j.id, 'resume'))} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ── Current Transfers ───────────────────────────────────────────────────────────

export function CurrentTransfers({ jobs, onLog, ...shared }: Shared & { jobs: Job[]; onLog: () => void }) {
  const current = jobs.filter(isActive).reverse(); // first started, first served
  if (current.length === 0) {
    return (
      <div className="space-y-3">
        <h2 className="text-xl font-semibold">Current Transfers</h2>
        <p className="text-slate-400">
          Nothing is being transferred right now. Finished transfers are in the{' '}
          <button className="underline text-slate-200" onClick={onLog}>
            Log
          </button>
          .
        </p>
      </div>
    );
  }
  const sum = (of: (j: Job) => number) => current.reduce((a, j) => a + of(j), 0);
  const moving = current.filter((j) => j.activeFiles > 0).length;
  const done = sum((j) => j.transferredBytes);
  const stats: [string, string, string?][] = [
    ['Speed now', ...formatSpeed(sum((j) => j.speedBps))],
    ['Transferred', formatBytes(done), allUnits(done)],
    ['Files copied', `${sum((j) => j.completedFiles)} of ${sum((j) => j.totalFiles)}`],
    ['Transfers', `${moving} running`, current.length > moving ? `${current.length - moving} waiting or paused` : undefined],
  ];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">Current Transfers</h2>
          <p className="text-sm text-slate-400 mt-1">
            They run on the servers. You can close this window and they go on. A paused transfer keeps what it copied,
            and each file goes on from where it stopped.
          </p>
        </div>
        <PauseAll jobs={current} {...shared} />
      </div>
      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {stats.map(([label, value, detail]) => (
          <div key={label} className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
            <dt className="text-sm text-slate-400">{label}</dt>
            <dd className="mt-1">
              <span className="block text-2xl font-semibold tabular-nums">{value}</span>
              {detail && <span className="block text-sm text-slate-400 tabular-nums">{detail}</span>}
            </dd>
          </div>
        ))}
      </dl>
      <div className="space-y-4">
        {current.map((j) => (
          <CurrentJob key={j.id} job={j} someoneRuns={moving > 0} {...shared} />
        ))}
      </div>
    </div>
  );
}

function stateText(j: Job, someoneRuns: boolean): [string, string] {
  if (j.state === 'paused') return ['Paused', 'bg-amber-900 text-amber-200'];
  if (j.state === 'retrying') return ['Retrying', 'bg-amber-900 text-amber-200'];
  if (j.state !== 'running') return ['Listing files', 'bg-slate-700 text-slate-200'];
  if (j.activeFiles > 0) return ['Running', 'bg-sky-900 text-sky-200'];
  if (j.conflicts > 0 && j.completedFiles + j.failedFiles + j.conflicts >= j.totalFiles) return ['Needs your choice', 'bg-amber-900 text-amber-200'];
  if (j.limitUntil) return ['Daily limit', 'bg-amber-900 text-amber-200'];
  return [someoneRuns ? 'Waiting in line' : 'Waiting', 'bg-slate-700 text-slate-200'];
}

function CurrentJob({ job: j, someoneRuns, ...shared }: Shared & { job: Job; someoneRuns: boolean }) {
  const run = runner(shared);
  const [open, setOpen] = useState(false);
  const pct = j.totalBytes > 0 ? Math.min(100, (j.transferredBytes / j.totalBytes) * 100) : 0;
  const [speed, speedDetail] = formatSpeed(j.speedBps);
  const left = j.totalBytes - j.transferredBytes;
  const [text, color] = stateText(j, someoneRuns);
  const average = (bps: number | null) => (bps ? formatSpeed(bps)[0] : '-');
  const facts: [string, string, string?][] = [
    ['Speed', speed, speedDetail],
    ['Average download', average(j.downloadBps)],
    ['Average upload', average(j.uploadBps)],
    ['Transferred', `${formatBytes(j.transferredBytes)} of ${formatBytes(j.totalBytes)}`, allUnits(j.transferredBytes)],
    (j.limitUntil || j.cap?.nextTry) && j.activeFiles === 0
      ? ['Tries again at', tryAt(j.limitUntil ?? j.cap!.nextTry!), `${formatDuration(took(j))} so far`]
      : ['Time left', j.speedBps > 0 ? formatDuration(left / j.speedBps) : '-', `${formatDuration(took(j))} so far`],
    ['Started', j.startedAt ? formatIST(j.startedAt) : 'Not yet'],
  ];
  return (
    <section className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium truncate">{j.name}</h3>
          <p className="text-sm text-slate-400 break-words">{route(shared.accounts, j)}</p>
          <p className="text-sm text-slate-400">Runs on {SERVER_NAMES[j.server] ?? j.server}</p>
          {j.server === 'auto' && j.cloudflareTakesPart === false && (
            <p className="text-xs text-slate-400">Cloudflare carries only MEGA to Google Drive, so Google and Oracle share this one by size.</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className={`text-xs px-2 py-0.5 rounded ${color}`}>{text}</span>
          {pausable(j) && <Btn label="Pause" onClick={() => run(api.jobAction(j.id, 'pause'))} />}
          {j.state === 'paused' && <Btn label="Resume" onClick={() => run(api.jobAction(j.id, 'resume'))} />}
          <Btn label="Cancel" onClick={() => run(api.jobAction(j.id, 'cancel'))} />
        </div>
      </div>
      <div
        className="h-2 bg-slate-800 rounded overflow-hidden mt-3"
        role="progressbar"
        aria-label={`Progress of ${j.name}`}
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="h-full bg-sky-500 transition-[width]" style={{ width: `${pct}%` }} />
      </div>
      <dl className="grid grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-3 mt-3 text-sm">
        {facts.map(([label, value, detail]) => (
          <div key={label}>
            <dt className="text-slate-400">{label}</dt>
            <dd className="tabular-nums">
              {value}
              {detail && <span className="block text-xs text-slate-400">{detail}</span>}
            </dd>
          </div>
        ))}
      </dl>
      {j.routes && j.routes.length > 0 && <RouteCards routes={j.routes} />}
      {j.cap && j.activeFiles === 0 ? (
        <CapNote cap={j.cap} />
      ) : (
        j.limitUntil &&
        j.activeFiles === 0 && (
          <p className="mt-3 rounded border border-amber-700 bg-amber-950/30 px-3 py-2 text-sm">
            This Google Drive account has reached Google's daily upload limit (750 GB in any 24 hours). This transfer
            waits and tries again at {formatIST(j.limitUntil)} by itself; nothing is lost and you need not do anything.
          </p>
        )
      )}
      {j.conflicts > 0 && (
        <div className="mt-3 rounded border border-amber-700 bg-amber-950/30 px-3 py-2 text-sm flex flex-wrap items-center gap-2">
          <span className="flex-1 min-w-60">
            {j.conflicts === 1 ? '1 file already exists' : `${j.conflicts} files already exist`} in {cloudOf(shared.accounts, j.destAccountId)}. Open
            the list to choose one by one, or for all:
          </span>
          {CHOICES.map(([action, label]) => (
            <Btn key={action} label={j.conflicts === 1 ? label : `${label} (all)`} onClick={() => run(api.resolveConflicts(j.id, action))} />
          ))}
        </div>
      )}
      <button className="mt-3 text-sm text-slate-300 hover:text-white" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? '-' : '+'} Files: {j.completedFiles} of {j.totalFiles} copied
        {j.failedFiles > 0 && <span className="text-red-400">, {j.failedFiles} failed</span>}
        {j.skippedFiles > 0 && <span className="text-amber-400">, {j.skippedFiles} skipped</span>}
      </button>
      {open && <FileList job={j} live {...shared} />}
    </section>
  );
}

const ROUTE_COLOR: Record<RouteCard['state'], string> = {
  Running: 'bg-sky-900 text-sky-200',
  'Daily limit': 'bg-amber-900 text-amber-200',
  'Stopped today': 'bg-amber-900 text-amber-200',
  Paused: 'bg-amber-900 text-amber-200',
  Waiting: 'bg-slate-700 text-slate-200',
  Done: 'bg-emerald-900 text-emerald-200',
  'Listing files': 'bg-slate-700 text-slate-200',
};

/** A transfer split by size: one card per route, each with its own speed, files and bytes. */
function RouteCards({ routes }: { routes: RouteCard[] }) {
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 mt-3" aria-label="Routes carrying this transfer">
      {routes.map((r) => (
        <li key={r.route} className="border border-slate-700 rounded-lg p-3 bg-slate-950/40 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{r.label}</span>
            <span className={`text-xs px-2 py-0.5 rounded ${ROUTE_COLOR[r.state]}`}>{r.state}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 mt-2 tabular-nums">
            <dt className="text-slate-400">Speed</dt>
            <dd>{r.speedBps > 0 ? formatSpeed(r.speedBps)[0] : '-'}</dd>
            <dt className="text-slate-400">Average download</dt>
            <dd>{r.downloadBps ? formatSpeed(r.downloadBps)[0] : '-'}</dd>
            <dt className="text-slate-400">Average upload</dt>
            <dd>{r.uploadBps ? formatSpeed(r.uploadBps)[0] : '-'}</dd>
            <dt className="text-slate-400">On their way</dt>
            <dd>{r.activeFiles}</dd>
            <dt className="text-slate-400">Files copied</dt>
            <dd>
              {r.completedFiles}
              {r.failedFiles > 0 && <span className="text-red-400">, {r.failedFiles} failed</span>}
            </dd>
            <dt className="text-slate-400">Transferred</dt>
            <dd title={allUnits(r.transferredBytes)}>{formatBytes(r.transferredBytes)}</dd>
            {r.billing && <BillRow bill={r.billing} />}
          </dl>
          {r.stoppedUntil && (
            <p className="mt-2 text-xs text-amber-200">
              Cloudflare's limit for today is reached. The other routes take its files; it goes on at {formatIST(r.stoppedUntil)}.
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What the route's provider bills this month so far, from its own billing; a dash and the reason when it cannot be told. */
function BillRow({ bill }: { bill: RouteBill }) {
  const since = `Since ${formatDay(bill.periodStart)}${bill.asOf ? `, as of ${formatIST(bill.asOf)}` : ''}`;
  return (
    <>
      <dt className="text-slate-400">This month</dt>
      <dd title={since}>
        {bill.amount === null ? '-' : formatMoney(bill.amount, bill.currency)}
        {(bill.note || bill.amount !== null) && (
          <span className="block text-xs text-slate-500">{bill.amount === null ? bill.note : (bill.note ?? since)}</span>
        )}
      </dd>
    </>
  );
}

/** A retry time; one already past reads as "any moment". */
const tryAt = (iso: string) => (Date.parse(iso) <= Date.now() ? 'Any moment' : formatIST(iso));

/** Why a transfer waits on Google's daily upload cap, with the figures behind it. */
function CapNote({ cap }: { cap: CapInfo }) {
  const lifted = Date.parse(cap.liftsAround) <= Date.now();
  return (
    <div className="mt-3 rounded border border-amber-700 bg-amber-950/30 px-3 py-2 text-sm space-y-1.5">
      <p>
        Google has not taken uploads into this Google Drive account since {formatIST(cap.since)}. Google lets one account take in
        about 750 GB a day, counting every transfer into it, and {formatBytes(cap.bytes)} went in during the 24 hours before that
        {cap.transfers.length > 1 ? ':' : '.'}
      </p>
      {cap.transfers.length > 1 && (
        <ul className="list-disc pl-5 text-slate-300">
          {cap.transfers.slice(0, 4).map((t) => (
            <li key={t.name}>
              {t.name}: {formatBytes(t.bytes)}
            </li>
          ))}
        </ul>
      )}
      <p>
        {lifted
          ? `Google usually lifts this about 24 hours after it begins, which was ${formatIST(cap.liftsAround)}, so it should go on at the next try.`
          : `Google usually lifts this about 24 hours after it begins, so around ${formatIST(cap.liftsAround)}.`}{' '}
        This transfer tries again by itself about once an hour
        {cap.nextTry ? ` (next: ${tryAt(cap.nextTry).replace('Any', 'any')})` : ''}. Nothing is lost
        and you need not do anything.
      </p>
      <p className="text-xs text-slate-400">Two large transfers into the same Google account on one day share that 750 GB.</p>
    </div>
  );
}

// ── Log ─────────────────────────────────────────────────────────────────────────

const RESULT: Record<string, [string, string]> = {
  completed: ['Finished', 'text-emerald-400'],
  failed: ['Failed', 'text-red-400'],
  cancelled: ['Cancelled', 'text-amber-400'],
};

export function TransferLog({ jobs, ...shared }: Shared & { jobs: Job[] }) {
  const run = runner(shared);
  const [older, setOlder] = useState<Job[]>([]);
  const [more, setMore] = useState(true);
  const [open, setOpen] = useState<string | null>(null);

  const newest = new Set(jobs.map((j) => j.id));
  const all = [...jobs, ...older.filter((j) => !newest.has(j.id))];
  const loadOlder = () =>
    api.listJobs(all.length).then(
      (page) => {
        setOlder((o) => [...o, ...page]);
        setMore(page.length === 100);
      },
      (e: Error) => shared.onError(e.message),
    );

  const ended = all.filter((j) => j.state === 'completed' || j.state === 'failed');
  const good = ended.filter((j) => j.state === 'completed').length;
  const sum = (of: (j: Job) => number) => all.reduce((a, j) => a + of(j), 0);
  const stats: [string, string][] = [
    ['Transfers', String(all.length)],
    ['Files copied', String(sum((j) => j.completedFiles))],
    ['Data copied', formatBytes(sum((j) => j.transferredBytes))],
    ['Finished without errors', ended.length > 0 ? `${Math.round((good / ended.length) * 100)}%` : '-'],
  ];

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-semibold">Log</h2>
      {all.length === 0 ? (
        <p className="text-slate-400">No transfers yet. Each one is listed here with its date, files, size and duration.</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            {stats.map(([label, value]) => (
              <div key={label} className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
                <dt className="text-sm text-slate-400">{label}</dt>
                <dd className="text-2xl font-semibold mt-1 tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="overflow-x-auto border border-slate-700 rounded-lg">
            <table className="w-full text-sm whitespace-nowrap">
              <thead className="bg-slate-900 text-left text-slate-400">
                <tr>
                  {['Started', 'Transfer', 'Server', 'Files', 'Size', 'Duration', 'Average download', 'Average upload', 'Result'].map((h) => (
                    <th key={h} className="px-3 py-2 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {all.map((j) => {
                  const sec = took(j);
                  const [text, color] = RESULT[j.state] ?? ['In progress', 'text-sky-400'];
                  return (
                    <Fragment key={j.id}>
                      <tr className="border-t border-slate-800 align-top tabular-nums">
                        <td className="px-3 py-2">{formatIST(j.startedAt ?? j.createdAt)}</td>
                        <td className="px-3 py-2 whitespace-normal min-w-64">
                          <button className="text-left hover:text-sky-400" aria-expanded={open === j.id} onClick={() => setOpen(open === j.id ? null : j.id)}>
                            <span className="text-slate-400">{open === j.id ? '-' : '+'}</span> {j.name}
                          </button>
                          <span className="block text-slate-400 break-words">{route(shared.accounts, j)}</span>
                          {j.error && <span className="block text-red-400 break-words">{j.error}</span>}
                        </td>
                        <td className="px-3 py-2">
                          {SERVER_NAMES[j.server] ?? j.server}
                          {j.routes?.map((r) => (
                            <span key={r.route} className="block text-xs text-slate-400">
                              {r.label}: {r.completedFiles} files, {formatBytes(r.transferredBytes)}
                              {r.failedFiles > 0 && <span className="text-red-400">, {r.failedFiles} failed</span>}
                            </span>
                          ))}
                        </td>
                        <td className="px-3 py-2">
                          {j.completedFiles} of {j.totalFiles}
                          {j.failedFiles > 0 && <span className="block text-red-400">{j.failedFiles} failed</span>}
                          {j.skippedFiles > 0 && <span className="block text-amber-400">{j.skippedFiles} skipped</span>}
                        </td>
                        <td className="px-3 py-2" title={allUnits(j.transferredBytes)}>
                          {formatBytes(j.transferredBytes)}
                        </td>
                        <td className="px-3 py-2">
                          {j.startedAt ? formatDuration(sec) : '-'}
                          {j.transferredBytes > 0 && sec > 0 && (
                            <span className="block text-xs text-slate-400">{formatSpeed(j.transferredBytes / Math.max(1, sec))[0]} overall</span>
                          )}
                        </td>
                        <Speed bps={j.downloadBps} />
                        <Speed bps={j.uploadBps} />
                        <td className={`px-3 py-2 ${color}`}>
                          {text}
                          {!isActive(j) && j.failedFiles > 0 && (
                            <span className="block mt-1 text-slate-200">
                              <Btn label="Retry failed files" onClick={() => run(api.jobAction(j.id, 'retry'))} />
                            </span>
                          )}
                        </td>
                      </tr>
                      {open === j.id && (
                        <tr>
                          <td colSpan={9} className="px-3 pb-3 whitespace-normal">
                            <RunList job={j} live={isActive(j)} />
                            <FileList job={j} live={isActive(j)} {...shared} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {more && all.length >= 100 && <Btn label="Show older transfers" onClick={() => void loadOlder()} />}
        </>
      )}
    </div>
  );
}

function Speed({ bps }: { bps: number | null }) {
  if (!bps) return <td className="px-3 py-2">-</td>;
  const [main, other] = formatSpeed(bps);
  return (
    <td className="px-3 py-2">
      {main}
      <span className="block text-xs text-slate-400">{other}</span>
    </td>
  );
}

// ── runs of one transfer ────────────────────────────────────────────────────────

const END_COLOR: Record<string, string> = {
  Running: 'text-sky-400',
  Paused: 'text-amber-400',
  'Daily limit': 'text-amber-400',
  Cancelled: 'text-red-400',
  Finished: 'text-emerald-400',
  Stopped: 'text-slate-400',
};

/** One entry per route, each opening to its runs: when, how long, how much and how fast. */
function RunList({ job, live }: { job: Job; live: boolean }) {
  const [routes, setRoutes] = useState<RouteRuns[] | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const load = useCallback(() => api.jobRuns(job.id).then(setRoutes).catch(() => {}), [job.id]);
  useEffect(() => void load(), [load, job.state]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [live, load]);
  if (!routes) return <p className="text-slate-400 py-2">Loading runs...</p>;
  if (routes.length === 0) return <p className="text-slate-400 py-2">No file has finished yet, so there are no runs to show.</p>;
  const toggle = (r: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(r)) n.delete(r);
      else n.add(r);
      return n;
    });
  return (
    <div className="my-3 space-y-2">
      <h3 className="font-medium">Runs</h3>
      {routes.map((r) => (
        <div key={r.route} className="border border-slate-700 rounded-lg">
          <button
            type="button"
            className="w-full text-left px-3 py-2 hover:bg-slate-800/50"
            aria-expanded={open.has(r.route)}
            onClick={() => toggle(r.route)}
          >
            <span className="text-slate-400">{open.has(r.route) ? '-' : '+'}</span> <span className="font-medium">{r.label}</span>
            <span className="text-slate-400">
              {' '}
              {r.runs.length} {r.runs.length === 1 ? 'run' : 'runs'}, {r.files} files, {formatBytes(r.bytes)} in {formatDuration(r.seconds)}
              {r.bps > 0 && `, ${formatSpeed(r.bps)[0]} on average`}
            </span>
          </button>
          {open.has(r.route) && (
            <div className="overflow-x-auto border-t border-slate-800">
              <table className="w-full text-sm whitespace-nowrap tabular-nums">
                <thead className="text-left text-slate-400">
                  <tr>
                    {['From', 'To', 'How long', 'Files', 'Data', 'Rate', 'Began', 'Ended'].map((h) => (
                      <th key={h} className="px-3 py-1.5 font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {r.runs.map((s) => (
                    <tr key={s.startedAt} className="border-t border-slate-800">
                      <td className="px-3 py-1.5">{formatIST(s.startedAt)}</td>
                      <td className="px-3 py-1.5">{s.endReason === 'Running' ? 'now' : formatIST(s.endedAt)}</td>
                      <td className="px-3 py-1.5">{formatDuration(s.seconds)}</td>
                      <td className="px-3 py-1.5">{s.files}</td>
                      <td className="px-3 py-1.5" title={allUnits(s.bytes)}>
                        {formatBytes(s.bytes)}
                      </td>
                      <td className="px-3 py-1.5">{s.bps > 0 ? formatSpeed(s.bps)[0] : '-'}</td>
                      <td className="px-3 py-1.5 text-slate-300">{s.startReason}</td>
                      <td className={`px-3 py-1.5 ${END_COLOR[s.endReason] ?? ''}`}>{s.endReason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
      <p className="text-xs text-slate-400">
        A run ends when the transfer is paused, cancelled or reaches the daily limit, or when no file finishes for 15 minutes.
      </p>
    </div>
  );
}

// ── files of one transfer ───────────────────────────────────────────────────────

function FileList({ job, live, fileProgress, filesVersion, ...shared }: Shared & { job: Job; live: boolean }) {
  const [files, setFiles] = useState<JobFile[] | null>(null);
  const load = useCallback(() => api.jobFiles(job.id).then(setFiles).catch(() => {}), [job.id]);
  useEffect(() => void load(), [load, filesVersion, job.state, job.conflicts]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [live, load]);

  if (!files) return <p className="mt-2 text-sm text-slate-400">Loading files…</p>;
  if (files.length === 0) return <p className="mt-2 text-sm text-slate-400">No files listed yet.</p>;
  return (
    <ul className="mt-2 border-t border-slate-800 pt-2 space-y-1.5 max-h-96 overflow-auto">
      {files.map((f) => (
        <FileRow key={f.id} jobId={job.id} file={f} progress={fileProgress.get(f.id)} act={(w) => void w.then(load, (e: Error) => shared.onError(e.message)).then(shared.onChanged)} />
      ))}
      {files.length === 2000 && <li className="text-sm text-slate-400">Only the first 2,000 files are shown.</li>}
    </ul>
  );
}

function FileRow({
  jobId,
  file: f,
  progress,
  act,
}: {
  jobId: string;
  file: JobFile;
  progress?: FileProgress;
  act: (work: Promise<unknown>) => void;
}) {
  const moving = f.state === 'downloading' || f.state === 'uploading';
  const done = moving ? Math.max(f.committedOffset, progress?.committedOffset ?? 0) : f.committedOffset;
  const ended = ['completed', 'cancelled', 'skipped', 'failed'].includes(f.state);
  const pct = f.size > 0 ? Math.min(100, (done / f.size) * 100) : 0;

  return (
    <li className="text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex-1 min-w-40 truncate" title={f.path}>
          {f.path}
        </span>
        {f.conflict ? (
          <>
            <span className="text-amber-400">already exists ({formatBytes(f.size)} in the source)</span>
            <span className="flex gap-1">
              {CHOICES.map(([action, label]) => (
                <Btn key={action} label={label} onClick={() => act(api.resolveConflicts(jobId, action, f.id))} />
              ))}
            </span>
          </>
        ) : (
          <>
            <span className="text-slate-400 tabular-nums">
              {ended || done === 0 ? formatBytes(f.size) : `${formatBytes(done)} of ${formatBytes(f.size)}`}
              {moving && progress && progress.bps > 0 && `, ${formatSpeed(progress.bps)[0]}`}
            </span>
            {f.state === 'completed' && <span className="text-emerald-400">copied{f.finishedAt ? ` ${formatIST(f.finishedAt)}` : ''}</span>}
            {f.state === 'failed' && <span className="text-red-400 break-words">failed{f.error ? `: ${f.error}` : ''}</span>}
            {f.state === 'skipped' && <span className="text-amber-400">skipped{f.error ? `: ${f.error}` : ''}</span>}
            {f.state === 'cancelled' && <span className="text-amber-400">cancelled</span>}
            {f.paused && !ended && <span className="text-amber-400">paused</span>}
            {!ended && (
              <span className="flex gap-1">
                <Btn
                  label={f.paused ? 'Resume' : 'Pause'}
                  onClick={() => act(api.fileAction(jobId, f.id, f.paused ? 'resume' : 'pause'))}
                />
                <Btn label="Cancel" onClick={() => act(api.fileAction(jobId, f.id, 'cancel'))} />
              </span>
            )}
          </>
        )}
      </div>
      {!ended && !f.conflict && done > 0 && (
        <div className="h-1 bg-slate-800 rounded overflow-hidden mt-1">
          <div className={`h-full ${f.paused ? 'bg-amber-500' : 'bg-sky-500'}`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </li>
  );
}

function Btn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button className="text-xs px-2 py-1 rounded bg-slate-700 hover:bg-slate-600" onClick={onClick}>
      {label}
    </button>
  );
}
