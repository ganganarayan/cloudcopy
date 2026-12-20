import { useCallback, useEffect, useRef, useState } from 'react';
import { api, formatBytes, formatCount, formatIST, PROVIDER_NAMES, type Account, type IndexStatus } from './api.js';

const working = (s: IndexStatus) => s.progress !== null || (!s.finishedAt && !s.error);

/** State of the file lists: asked for often while a scan runs, seldom otherwise. */
export function useIndexStatus(accounts: Account[]): { status: IndexStatus[]; check: () => void } {
  const [status, setStatus] = useState<IndexStatus[]>([]);
  const fastUntil = useRef(0);
  const [round, setRound] = useState(0);
  const ids = accounts.map((a) => a.id).join();

  const load = useCallback((open = false) => api.indexStatus(open).then(setStatus).catch(() => {}), []);
  useEffect(() => {
    const opened = () => {
      if (document.visibilityState !== 'visible') return;
      fastUntil.current = Date.now() + 15_000;
      void load(true);
    };
    opened();
    document.addEventListener('visibilitychange', opened);
    return () => document.removeEventListener('visibilitychange', opened);
  }, [load, ids]);

  const busy = status.some(working);
  useEffect(() => {
    const t = setTimeout(
      () => void load().then(() => setRound((r) => r + 1)),
      busy || Date.now() < fastUntil.current ? 1500 : 20_000,
    );
    return () => clearTimeout(t);
  }, [round, busy, load]);

  const check = useCallback(() => {
    fastUntil.current = Date.now() + 15_000;
    void load().then(() => setRound((r) => r + 1));
  }, [load]);
  return { status, check };
}

/** The bar at the bottom: how far the file list of each account is. */
export function IndexBar({ accounts, status }: { accounts: Account[]; status: IndexStatus[] }) {
  const rows = status.flatMap((s) => {
    const account = accounts.find((a) => a.id === s.accountId);
    return account ? [{ s, account }] : [];
  });
  if (rows.length === 0) return null;
  return (
    <footer aria-label="File lists" className="fixed bottom-0 inset-x-0 z-20 border-t border-slate-700 bg-slate-900/95 backdrop-blur px-6 py-2">
      <div className="max-w-6xl mx-auto grid gap-x-8 gap-y-1.5 md:grid-cols-2">
        {rows.map(({ s, account }) => (
          <Row key={s.accountId} s={s} name={`${PROVIDER_NAMES[account.providerId] ?? ''} ${account.label}`} />
        ))}
      </div>
    </footer>
  );
}

function Row({ s, name }: { s: IndexStatus; name: string }) {
  const p = s.progress;
  const listed = p && p.phase !== 'waiting';
  const part = listed && p.expectedBytes ? Math.min(0.99, p.bytes / p.expectedBytes) : null;
  const text = p
    ? p.phase === 'waiting'
      ? 'Waiting for the list of files. This can take a minute.'
      : `${p.phase === 'finishing' ? 'Almost done' : 'Scanning'}: ${formatCount(p.files)} files, ${formatBytes(p.bytes)}`
    : s.finishedAt
      ? `${formatCount(s.files ?? 0)} files, ${formatBytes(s.bytes ?? 0)}. Checked ${formatIST(s.finishedAt)}`
      : s.error
        ? 'Not scanned'
        : 'Waiting for its turn to be scanned';
  return (
    <div className="min-w-0 text-xs">
      <div className="flex items-baseline gap-2">
        <span className="truncate font-medium">{name}</span>
        <span className="ml-auto shrink-0 text-slate-300 tabular-nums">
          {text}
          {part !== null && ` (${Math.floor(part * 100)}%)`}
        </span>
      </div>
      {working(s) && (
        <div
          role="progressbar"
          aria-label={`Scan of ${name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={part === null ? undefined : Math.floor(part * 100)}
          className="mt-1 h-1.5 rounded-full bg-slate-700 overflow-hidden"
        >
          <div
            className={`h-full rounded-full bg-sky-500 transition-[width] duration-700 ${part === null ? 'w-1/3 animate-pulse' : ''}`}
            style={part === null ? undefined : { width: `${part * 100}%` }}
          />
        </div>
      )}
      {s.error && !p && <p className="text-amber-300 break-words">Last scan failed: {s.error}. Press Refresh to try again.</p>}
    </div>
  );
}
