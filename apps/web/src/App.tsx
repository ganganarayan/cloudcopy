import { useCallback, useEffect, useState } from 'react';
import {
  api,
  connectWs,
  defaultTransferOptions,
  formatBytes,
  formatIST,
  type Account,
  type ConflictAction,
  type Job,
  type JobFile,
  type TransferOptions,
  type User,
} from './api.js';
import { FolderPane, type Selected } from './FolderPane.js';
import { AccessRequests } from './AccessRequests.js';
import { PasswordInput } from './PasswordInput.js';
import { SettingsPage } from './SettingsPage.js';
import { ServerPicker } from './ServerPicker.js';
import { TransferOptionsPanel } from './TransferOptions.js';

const ACTIVE = new Set(['queued', 'preparing', 'scanning', 'planning', 'running', 'retrying', 'paused']);

export interface FileProgress {
  committedOffset: number;
  sizeBytes: number;
  bps: number;
  etaSec: number | null;
}

type Page = 'transfers' | 'settings';
const pageFromUrl = (): Page => (location.pathname === '/settings' ? 'settings' : 'transfers');

export function App({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [fileProgress, setFileProgress] = useState<Map<string, FileProgress>>(new Map());
  const [filesVersion, setFilesVersion] = useState(0);
  const [notifications, setNotifications] = useState<{ id: string; type: string; at: string }[]>([]);
  const [bellPulse, setBellPulse] = useState(false);
  const [showBell, setShowBell] = useState(false);

  const [sourceId, setSourceId] = useState<string>('');
  const [destId, setDestId] = useState<string>('');
  const [selected, setSelected] = useState<Map<string, Selected>>(new Map());
  const [destFolder, setDestFolder] = useState<{ id: string; path: string }>({ id: 'root', path: '' });
  const [options, setOptions] = useState<TransferOptions>(defaultTransferOptions);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [page, setPage] = useState<Page>(pageFromUrl);
  const goTo = (p: Page) => {
    history.pushState({}, '', p === 'settings' ? '/settings' : '/');
    setPage(p);
  };

  useEffect(() => {
    const onBack = () => setPage(pageFromUrl());
    window.addEventListener('popstate', onBack);
    api.settings().then((s) => setOptions(s.transferDefaults)).catch(() => {});
    return () => window.removeEventListener('popstate', onBack);
  }, []);

  const refreshAccounts = useCallback(() => api.listAccounts().then(setAccounts).catch(() => {}), []);
  const refreshJobs = useCallback(() => api.listJobs().then(setJobs).catch(() => {}), []);

  useEffect(() => {
    refreshAccounts();
    refreshJobs();
    const ws = connectWs((ev) => {
      const t = ev.t as string;
      if (t === 'notification') {
        setNotifications((n) => [{ id: String(ev.eventId), type: String(ev.type), at: String(ev.createdAt) }, ...n].slice(0, 30));
        setBellPulse(true);
        setTimeout(() => setBellPulse(false), 4000);
      }
      if (t === 'file.progress') {
        setFileProgress((m) => {
          const next = new Map(m);
          next.set(String(ev.fileId), {
            committedOffset: Number(ev.committedOffset),
            sizeBytes: Number(ev.sizeBytes),
            bps: Number(ev.bps),
            etaSec: ev.etaSec == null ? null : Number(ev.etaSec),
          });
          return next;
        });
      }
      if (t === 'file.state') setFilesVersion((v) => v + 1);
      if (t === 'job.state' || t === 'file.state') refreshJobs();
    });
    return () => ws.close();
  }, [refreshAccounts, refreshJobs]);

  // Poll while jobs are active so progress bars move even between WS events.
  useEffect(() => {
    if (!jobs.some((j) => ACTIVE.has(j.state))) return;
    const t = setInterval(refreshJobs, 1200);
    return () => clearInterval(t);
  }, [jobs, refreshJobs]);

  // Drive OAuth returns to /?drive=connected — surface it and refresh.
  useEffect(() => {
    const p = new URLSearchParams(location.search);
    if (p.get('drive') === 'connected') {
      setToast('Google Drive connected');
      refreshAccounts();
      history.replaceState({}, '', '/');
    } else if (p.get('drive') === 'error') {
      setToast('Google Drive connection failed');
      history.replaceState({}, '', '/');
    }
  }, [refreshAccounts]);

  const megaAccounts = accounts.filter((a) => a.providerId === 'mega');
  const driveAccounts = accounts.filter((a) => a.providerId === 'gdrive');
  const source = accounts.find((a) => a.id === sourceId);
  const dest = accounts.find((a) => a.id === destId);

  const toggle = (item: Selected) => {
    const key = `${item.isFolder ? 'folder' : 'file'}:${item.nodeId}`;
    setSelected((m) => {
      const next = new Map(m);
      if (next.has(key)) next.delete(key);
      else next.set(key, item);
      return next;
    });
  };

  const startTransfer = async () => {
    if (!source || !dest || selected.size === 0) return;
    if (options.operation === 'move') {
      const ok = window.confirm(
        `MOVE will permanently DELETE the selected source file(s) from MEGA after each is transferred and verified.\n\nThis cannot be undone. Continue?`,
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      await api.createJob({
        name: `${source.label} → ${dest.label}`,
        sourceAccountId: source.id,
        destAccountId: dest.id,
        sourceSelection: [...selected.values()],
        destFolderId: destFolder.id,
        destFolderPath: destFolder.path,
        options,
      });
      setSelected(new Map());
      setToast('Transfer started');
      refreshJobs();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const unread = notifications.length;

  return (
    <div className="min-h-screen">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-3 border-b border-slate-800 sticky top-0 bg-[#0b0f17]/90 backdrop-blur z-10">
        <h1 className="text-lg font-semibold flex items-center gap-2">
          <span>☁️</span> Cloud Copy
        </h1>
        <nav className="flex gap-1 text-sm sm:mr-auto">
          {(['transfers', 'settings'] as const).map((p) => (
            <button
              key={p}
              aria-current={page === p ? 'page' : undefined}
              className={`px-3 py-1.5 rounded-lg capitalize ${page === p ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'}`}
              onClick={() => goTo(p)}
            >
              {p}
            </button>
          ))}
        </nav>
        <div className="flex items-center gap-4">
        <div className="text-sm text-right hidden sm:block">
          <div>{user.displayName ?? user.email}</div>
          {user.role === 'super_admin' && <div className="text-xs text-sky-400">Super admin</div>}
        </div>
        <button className="text-sm px-2 py-1 rounded bg-slate-700 hover:bg-slate-600" onClick={onSignOut}>
          Sign out
        </button>
        <div className="relative">
          <button
            className={`relative text-2xl transition-transform ${bellPulse ? 'animate-bounce' : ''}`}
            onClick={() => setShowBell((s) => !s)}
            title="Notifications"
          >
            🔔
            {unread > 0 && (
              <span className="absolute -top-1 -right-1 flex h-4 w-4">
                {bellPulse && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-75" />}
                <span className="relative inline-flex rounded-full h-4 w-4 bg-red-500 text-[10px] items-center justify-center">
                  {unread}
                </span>
              </span>
            )}
          </button>
          {showBell && (
            <div className="absolute right-0 mt-2 w-72 max-h-80 overflow-auto bg-slate-900 border border-slate-700 rounded-lg shadow-xl text-sm">
              {notifications.length === 0 ? (
                <div className="p-4 text-slate-500">No notifications</div>
              ) : (
                notifications.map((n) => (
                  <div key={n.id} className="px-3 py-2 border-b border-slate-800 last:border-0">
                    <div className="font-medium">{n.type}</div>
                    <div className="text-slate-500 text-xs">{formatIST(n.at)}</div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto p-6 space-y-8">
        {page === 'settings' ? (
          <SettingsPage onToast={setToast} onDefaults={setOptions} />
        ) : (
          <>
        {user.role === 'super_admin' && <AccessRequests onToast={setToast} />}
        <Stats jobs={jobs} />
        <Accounts
          megaAccounts={megaAccounts}
          driveAccounts={driveAccounts}
          onChange={refreshAccounts}
          onToast={setToast}
        />

        <section>
          <h2 className="text-sm font-semibold text-slate-400 uppercase mb-3">Transfer</h2>
          <ServerPicker onSettings={user.role === 'super_admin' ? () => goTo('settings') : undefined} />
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <select
                className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
                value={sourceId}
                onChange={(e) => {
                  setSourceId(e.target.value);
                  setSelected(new Map());
                }}
              >
                <option value="">Select source (MEGA)…</option>
                {megaAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <div className="h-96">
                {source ? (
                  <FolderPane account={source} mode="source" selected={selected} onToggle={toggle} />
                ) : (
                  <EmptyPane text="Pick a MEGA account to browse" />
                )}
              </div>
            </div>

            <div className="space-y-2">
              <select
                className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
                value={destId}
                onChange={(e) => setDestId(e.target.value)}
              >
                <option value="">Select destination (Google Drive)…</option>
                {driveAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <div className="h-96">
                {dest ? (
                  <FolderPane account={dest} mode="dest" onDestFolder={(id, path) => setDestFolder({ id, path })} />
                ) : (
                  <EmptyPane text="Pick a Drive account for the destination" />
                )}
              </div>
            </div>
          </div>

          <div className="mt-4">
            <TransferOptionsPanel value={options} onChange={setOptions} />
          </div>

          <div className="mt-4 flex items-center justify-between">
            <div className="text-sm text-slate-400">{selected.size} item(s) selected</div>
            <button
              className={`px-5 py-2 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed font-medium ${
                options.operation === 'move' ? 'bg-orange-600 hover:bg-orange-500' : 'bg-sky-600 hover:bg-sky-500'
              }`}
              disabled={!source || !dest || selected.size === 0 || busy}
              onClick={startTransfer}
            >
              {busy ? 'Starting…' : options.operation === 'move' ? 'Move →' : 'Transfer →'}
            </button>
          </div>
        </section>

        <Jobs
          jobs={jobs}
          fileProgress={fileProgress}
          filesVersion={filesVersion}
          onJobAction={(id, a) => api.jobAction(id, a).then(refreshJobs)}
          onFileAction={(jobId, fileId, a) => api.fileAction(jobId, fileId, a).then(() => setFilesVersion((v) => v + 1))}
          onResolve={(jobId, action, fileId) =>
            api.resolveConflicts(jobId, action, fileId).then(
              () => {
                setFilesVersion((v) => v + 1);
                refreshJobs();
              },
              (e: Error) => setToast(e.message),
            )
          }
        />
          </>
        )}
      </main>

      {toast && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-800 border border-slate-600 px-4 py-2 rounded-lg shadow-lg text-sm cursor-pointer"
          onClick={() => setToast(null)}
        >
          {toast}
        </div>
      )}
    </div>
  );
}

function Stats({ jobs }: { jobs: Job[] }) {
  if (jobs.length === 0) return null;
  const sum = (of: (j: Job) => number) => jobs.reduce((a, j) => a + of(j), 0);
  const ended = jobs.filter((j) => j.state === 'completed' || j.state === 'failed');
  const good = ended.filter((j) => j.state === 'completed').length;
  const stats: [string, string][] = [
    ['Transfers', String(jobs.length)],
    ['Files copied', String(sum((j) => j.completedFiles))],
    ['Data copied', formatBytes(sum((j) => j.transferredBytes))],
    ['Finished without errors', ended.length > 0 ? `${Math.round((good / ended.length) * 100)}%` : '-'],
  ];
  return (
    <dl className="grid grid-cols-2 md:grid-cols-4 gap-4" title="Your last 100 transfers">
      {stats.map(([label, value]) => (
        <div key={label} className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
          <dt className="text-sm text-slate-400">{label}</dt>
          <dd className="text-2xl font-semibold mt-1 tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function EmptyPane({ text }: { text: string }) {
  return (
    <div className="h-full border border-dashed border-slate-700 rounded-lg flex items-center justify-center text-slate-600 text-sm">
      {text}
    </div>
  );
}

function Accounts({
  megaAccounts,
  driveAccounts,
  onChange,
  onToast,
}: {
  megaAccounts: Account[];
  driveAccounts: Account[];
  onChange: () => void;
  onToast: (s: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const addMega = async () => {
    if (!email || !password) return;
    setBusy(true);
    try {
      await api.addMega(email, password);
      setEmail('');
      setPassword('');
      onToast('MEGA account connected');
      onChange();
    } catch (e) {
      onToast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const connectDrive = async () => {
    try {
      const url = await api.driveConnectUrl();
      location.href = url;
    } catch (e) {
      onToast((e as Error).message);
    }
  };

  const remove = async (id: string) => {
    await api.deleteAccount(id);
    onChange();
  };

  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-400 uppercase mb-3">Accounts</h2>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
          <div className="font-medium mb-2">MEGA</div>
          <div className="flex flex-wrap gap-2 mb-3">
            <input
              className="flex-1 min-w-40 bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
              placeholder="MEGA email"
              name="mega-email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <div className="flex-1 min-w-40">
              <PasswordInput
                className="bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
                placeholder="MEGA password"
                name="mega-password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <button className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-sm disabled:opacity-40" disabled={busy} onClick={addMega}>
              Add
            </button>
          </div>
          <AccountList accounts={megaAccounts} onRemove={remove} />
        </div>

        <div className="border border-slate-700 rounded-lg p-4 bg-slate-900/40">
          <div className="font-medium mb-2 flex items-center justify-between">
            Google Drive
            <button className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-sm" onClick={connectDrive}>
              Connect
            </button>
          </div>
          <AccountList accounts={driveAccounts} onRemove={remove} />
        </div>
      </div>
    </section>
  );
}

function AccountList({ accounts, onRemove }: { accounts: Account[]; onRemove: (id: string) => void }) {
  if (accounts.length === 0) return <div className="text-slate-600 text-sm">None connected</div>;
  return (
    <ul className="space-y-1 text-sm">
      {accounts.map((a) => (
        <li key={a.id} className="flex items-center justify-between bg-slate-800/50 rounded px-2 py-1">
          <span className="truncate">
            {a.label} {a.status !== 'active' && <span className="text-amber-400">({a.status})</span>}
          </span>
          <button className="text-slate-500 hover:text-red-400" onClick={() => onRemove(a.id)}>
            ✕
          </button>
        </li>
      ))}
    </ul>
  );
}

type JobActionFn = (id: string, a: 'pause' | 'resume' | 'cancel' | 'retry') => void;
type ResolveFn = (jobId: string, action: ConflictAction, fileId?: string) => void;
type FileActionFn = (jobId: string, fileId: string, a: 'pause' | 'resume' | 'cancel') => void;

function Jobs({
  jobs,
  fileProgress,
  filesVersion,
  onJobAction,
  onFileAction,
  onResolve,
}: {
  jobs: Job[];
  fileProgress: Map<string, FileProgress>;
  filesVersion: number;
  onJobAction: JobActionFn;
  onFileAction: FileActionFn;
  onResolve: ResolveFn;
}) {
  if (jobs.length === 0) return null;
  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-400 uppercase mb-3">Jobs</h2>
      <div className="space-y-3">
        {jobs.map((j) => (
          <JobRow
            key={j.id}
            job={j}
            fileProgress={fileProgress}
            filesVersion={filesVersion}
            onJobAction={onJobAction}
            onFileAction={onFileAction}
            onResolve={onResolve}
          />
        ))}
      </div>
    </section>
  );
}

const CHOICES: [ConflictAction, string][] = [
  ['skip', 'Skip'],
  ['replace', 'Replace'],
  ['rename', 'Keep both'],
];

function JobRow({
  job: j,
  fileProgress,
  filesVersion,
  onJobAction,
  onFileAction,
  onResolve,
}: {
  job: Job;
  fileProgress: Map<string, FileProgress>;
  filesVersion: number;
  onJobAction: JobActionFn;
  onFileAction: FileActionFn;
  onResolve: ResolveFn;
}) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<JobFile[]>([]);
  const pct = j.totalBytes > 0 ? Math.min(100, Math.round((j.transferredBytes / j.totalBytes) * 100)) : 0;

  const loadFiles = useCallback(() => api.jobFiles(j.id).then(setFiles).catch(() => {}), [j.id]);
  useEffect(() => {
    if (open) loadFiles();
  }, [open, filesVersion, loadFiles]);

  return (
    <div className="border border-slate-700 rounded-lg p-3 bg-slate-900/40">
      <div className="flex items-center justify-between mb-2">
        <button className="font-medium flex items-center gap-2" onClick={() => setOpen((o) => !o)}>
          <span className="text-slate-500">{open ? '▾' : '▸'}</span>
          {j.name}
        </button>
        <div className="flex items-center gap-2">
          <StateBadge state={j.state} />
          {j.state === 'running' && <ActionBtn label="Pause all" onClick={() => onJobAction(j.id, 'pause')} />}
          {j.state === 'paused' && <ActionBtn label="Resume" onClick={() => onJobAction(j.id, 'resume')} />}
          {(j.state === 'failed' || j.failedFiles > 0) && <ActionBtn label="Retry" onClick={() => onJobAction(j.id, 'retry')} />}
          {ACTIVE.has(j.state) && <ActionBtn label="Cancel" onClick={() => onJobAction(j.id, 'cancel')} />}
        </div>
      </div>
      <div className="h-2 bg-slate-800 rounded overflow-hidden">
        <div className="h-full bg-sky-500 transition-all" style={{ width: `${pct}%` }} />
      </div>
      <div className="flex justify-between text-xs text-slate-400 mt-1">
        <span>
          {j.completedFiles}/{j.totalFiles} files
          {j.failedFiles > 0 && <span className="text-red-400"> · {j.failedFiles} failed</span>}
          {j.skippedFiles > 0 && <span className="text-amber-400"> · {j.skippedFiles} skipped</span>}
        </span>
        <span>
          {formatBytes(j.transferredBytes)} / {formatBytes(j.totalBytes)} ({pct}%)
        </span>
      </div>
      {j.conflicts > 0 && (
        <div className="mt-3 rounded border border-amber-700 bg-amber-950/30 px-3 py-2 text-sm flex flex-wrap items-center gap-2">
          <span className="flex-1 min-w-60">
            {j.conflicts === 1 ? '1 file already exists' : `${j.conflicts} files already exist`} in Drive. Open the list to choose one by one, or for all:
          </span>
          {CHOICES.map(([action, label]) => (
            <ActionBtn key={action} label={j.conflicts === 1 ? label : `${label} (all)`} onClick={() => onResolve(j.id, action)} />
          ))}
        </div>
      )}
      {j.error && <div className="text-red-400 text-xs mt-1">{j.error}</div>}

      {open && (
        <div className="mt-3 border-t border-slate-800 pt-2 space-y-1">
          {files.length === 0 && <div className="text-slate-600 text-xs">No files yet…</div>}
          {files.map((f) => (
            <FileRow key={f.id} jobId={j.id} file={f} progress={fileProgress.get(f.id)} onFileAction={onFileAction} onResolve={onResolve} />
          ))}
        </div>
      )}
    </div>
  );
}

function FileRow({
  jobId,
  file: f,
  progress,
  onFileAction,
  onResolve,
}: {
  jobId: string;
  file: JobFile;
  progress?: FileProgress;
  onFileAction: FileActionFn;
  onResolve: ResolveFn;
}) {
  const done = f.committedOffset || progress?.committedOffset || 0;
  const size = f.size || progress?.sizeBytes || 0;
  const live = f.state === 'downloading' || f.state === 'uploading';
  const pct = size > 0 ? Math.min(100, Math.round(((live ? progress?.committedOffset ?? done : done) / size) * 100)) : f.state === 'completed' ? 100 : 0;
  const name = f.path.split('/').pop();
  const terminal = f.state === 'completed' || f.state === 'cancelled' || f.state === 'skipped';

  if (f.conflict) {
    return (
      <div className="text-xs flex flex-wrap items-center gap-2">
        <span className="flex-1 truncate" title={f.path}>
          {name}
        </span>
        <span className="text-amber-400">already exists ({formatBytes(f.size)} in MEGA)</span>
        <span className="flex gap-1">
          {CHOICES.map(([action, label]) => (
            <MiniBtn key={action} label={label} onClick={() => onResolve(jobId, action, f.id)} />
          ))}
        </span>
      </div>
    );
  }

  return (
    <div className="text-xs">
      <div className="flex items-center gap-2">
        <span className="flex-1 truncate" title={f.path}>
          {name}
        </span>
        {f.paused && <span className="text-amber-400">paused</span>}
        {f.state === 'completed' && <span className="text-emerald-400">✓{f.verified === false ? ' (size only)' : ''}</span>}
        {f.state === 'failed' && <span className="text-red-400">failed</span>}
        {f.state === 'skipped' && <span className="text-amber-400">skipped{f.error ? `: ${f.error}` : ''}</span>}
        {live && progress && progress.bps > 0 && (
          <span className="text-slate-500">
            {formatBytes(progress.bps)}/s{progress.etaSec != null ? ` · ${fmtEta(progress.etaSec)}` : ''}
          </span>
        )}
        {!terminal && (
          <span className="flex gap-1">
            {f.paused ? (
              <MiniBtn label="Resume" onClick={() => onFileAction(jobId, f.id, 'resume')} />
            ) : (
              <MiniBtn label="Pause" onClick={() => onFileAction(jobId, f.id, 'pause')} />
            )}
            <MiniBtn label="Cancel" onClick={() => onFileAction(jobId, f.id, 'cancel')} />
          </span>
        )}
      </div>
      {!terminal && (
        <div className="h-1 bg-slate-800 rounded overflow-hidden mt-0.5">
          <div className={`h-full ${f.paused ? 'bg-amber-500' : 'bg-sky-500'} transition-all`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

function fmtEta(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
}

function StateBadge({ state }: { state: string }) {
  const color =
    state === 'completed'
      ? 'bg-emerald-900 text-emerald-300'
      : state === 'failed'
        ? 'bg-red-900 text-red-300'
        : state === 'running'
          ? 'bg-sky-900 text-sky-300'
          : state === 'paused'
            ? 'bg-amber-900 text-amber-300'
            : 'bg-slate-700 text-slate-300';
  return <span className={`text-xs px-2 py-0.5 rounded ${color}`}>{state}</span>;
}

function ActionBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button className="text-xs px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600" onClick={onClick}>
      {label}
    </button>
  );
}

function MiniBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button className="px-1.5 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-[11px]" onClick={onClick}>
      {label}
    </button>
  );
}
