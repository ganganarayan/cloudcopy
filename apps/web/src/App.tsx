import { useCallback, useEffect, useState } from 'react';
import { api, connectWs, defaultTransferOptions, formatIST, type Account, type Job, type TransferOptions, type User } from './api.js';
import { AccessRequests } from './AccessRequests.js';
import { PasswordInput } from './PasswordInput.js';
import { SettingsPage } from './SettingsPage.js';
import { ServerPicker } from './ServerPicker.js';
import { PAGE_IDS, pageFromUrl, PAGES, type Page } from './pages.js';
import { IndexBar, useIndexStatus } from './IndexBar.js';
import { TrashPage } from './TrashPage.js';
import { TransferPanel } from './TransferPanel.js';
import { ActiveStrip, CurrentTransfers, isActive, TransferLog, type FileProgress } from './Transfers.js';

export function App({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [fileProgress, setFileProgress] = useState<Map<string, FileProgress>>(new Map());
  const [filesVersion, setFilesVersion] = useState(0);
  const [notifications, setNotifications] = useState<{ id: string; type: string; at: string }[]>([]);
  const [bellPulse, setBellPulse] = useState(false);
  const [showBell, setShowBell] = useState(false);

  const [options, setOptions] = useState<TransferOptions>(defaultTransferOptions);
  const [toast, setToast] = useState<{ text: string; toCurrent?: boolean } | null>(null);
  const say = useCallback((text: string) => setToast({ text }), []);
  const [page, setPage] = useState<Page>(pageFromUrl);
  const refreshAccounts = useCallback(() => api.listAccounts().then(setAccounts).catch(() => {}), []);
  const { status: index, check: checkIndex } = useIndexStatus(accounts);
  const refreshJobs = useCallback(() => api.listJobs().then(setJobs).catch(() => {}), []);
  const goTo = (p: Page) => {
    history.pushState({}, '', PAGES[p].path);
    setPage(p);
    if (p === 'current' || p === 'log' || p === 'transfers') refreshJobs();
  };

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 10_000);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const onBack = () => setPage(pageFromUrl());
    window.addEventListener('popstate', onBack);
    api.settings().then((s) => setOptions(s.transferDefaults)).catch(() => {});
    return () => window.removeEventListener('popstate', onBack);
  }, []);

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
    if (!jobs.some(isActive)) return;
    const t = setInterval(refreshJobs, 1200);
    return () => clearInterval(t);
  }, [jobs, refreshJobs]);

  // Drive OAuth returns to /?drive=connected — surface it and refresh.
  useEffect(() => {
    const p = new URLSearchParams(location.search);
    if (p.get('drive') === 'connected') {
      say('Google Drive connected');
      refreshAccounts();
      history.replaceState({}, '', '/');
    } else if (p.get('drive') === 'error') {
      say('Google Drive connection failed');
      history.replaceState({}, '', '/');
    }
  }, [refreshAccounts, say]);

  const megaAccounts = accounts.filter((a) => a.providerId === 'mega');
  const driveAccounts = accounts.filter((a) => a.providerId === 'gdrive');
  const shared = {
    accounts,
    fileProgress,
    filesVersion,
    onChanged: () => {
      setFilesVersion((v) => v + 1);
      refreshJobs();
    },
    onError: say,
  };
  const running = jobs.filter(isActive).length;
  const unread = notifications.length;

  return (
    <div className="min-h-screen">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-3 border-b border-slate-800 sticky top-0 bg-[#0b0f17]/90 backdrop-blur z-10">
        <h1 className="text-lg font-semibold flex items-center gap-2">
          <span>☁️</span> Cloud Copy
        </h1>
        <nav className="flex flex-wrap gap-1 text-sm sm:mr-auto">
          {PAGE_IDS.map((p) => (
            <button
              key={p}
              aria-current={page === p ? 'page' : undefined}
              className={`px-3 py-1.5 rounded-lg ${page === p ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'}`}
              onClick={() => goTo(p)}
            >
              {PAGES[p].label}
              {p === 'current' && running > 0 && <span className="ml-1.5 px-1.5 rounded-full bg-sky-600 text-white text-xs">{running}</span>}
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

      <main className="max-w-6xl mx-auto p-6 pb-32 space-y-8">
        {/* Stays in place behind the other pages, so open folders and ticked files are not lost. */}
        <div hidden={page !== 'transfers'} className="space-y-8">
        {user.role === 'super_admin' && <AccessRequests onToast={say} />}
        <ActiveStrip jobs={jobs} onOpen={() => goTo('current')} {...shared} />
        <Accounts
          megaAccounts={megaAccounts}
          driveAccounts={driveAccounts}
          onChange={refreshAccounts}
          onToast={say}
        />

        <section>
          <h2 className="text-sm font-semibold text-slate-400 uppercase mb-3">Transfer</h2>
          <ServerPicker onError={say} />
          <TransferPanel
            accounts={accounts}
            index={index}
            onIndex={checkIndex}
            options={options}
            onOptions={setOptions}
            onError={say}
            onStarted={() => {
              setToast({
                text: 'Transfer started. You can close this window: the transfer is not affected, it runs on the server.',
                toCurrent: true,
              });
              refreshJobs();
            }}
          />
        </section>
        </div>
        {page === 'current' && <CurrentTransfers jobs={jobs} onLog={() => goTo('log')} {...shared} />}
        {page === 'log' && <TransferLog jobs={jobs} {...shared} />}
        {page === 'trash' && <TrashPage accounts={accounts} onToast={say} onChanged={checkIndex} />}
        {page === 'settings' && <SettingsPage email={user.email} onToast={say} onDefaults={setOptions} />}
      </main>

      <IndexBar accounts={accounts} status={index} />

      {toast && (
        <div
          role="status"
          className="fixed bottom-24 left-1/2 -translate-x-1/2 w-max max-w-[calc(100vw-2rem)] bg-slate-800 border border-slate-600 px-4 py-2 rounded-lg shadow-lg text-sm flex items-center gap-3 z-30"
        >
          <span>{toast.text}</span>
          {toast.toCurrent && (
            <button
              className="shrink-0 px-2 py-1 rounded bg-sky-600 hover:bg-sky-500"
              onClick={() => {
                setToast(null);
                goTo('current');
              }}
            >
              See Current Transfers
            </button>
          )}
          <button className="shrink-0 text-slate-400 hover:text-slate-200" aria-label="Close message" onClick={() => setToast(null)}>
            ✕
          </button>
        </div>
      )}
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
