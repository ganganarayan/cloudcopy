import { useCallback, useEffect, useState } from 'react';
import { api, formatBytes, formatCount, formatIST, PROVIDER_NAMES, type Account, type TrashItem } from './api.js';

/** What was deleted in this app, until it is deleted for good. */
export function TrashPage({ accounts, onToast, onChanged }: { accounts: Account[]; onToast: (s: string) => void; onChanged: () => void }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api.trash().then(
        (t) => {
          setItems(t);
          setError(null);
        },
        (e: Error) => setError(e.message),
      ),
    [],
  );
  useEffect(() => void load(), [load]);

  const restore = async (item: TrashItem) => {
    setBusy(item.id);
    try {
      const { path } = await api.restore(item.id);
      onToast(`Restored: ${path}`);
      onChanged();
    } catch (e) {
      onToast((e as Error).message);
    } finally {
      setBusy(null);
      void load();
    }
  };
  const total = (items ?? []).reduce((a, i) => a + i.size, 0);

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-slate-400 uppercase mb-2">Trash</h2>
        <p className="text-sm text-slate-300 max-w-3xl">
          What you delete in this app stays here for 30 days, then it is deleted for good. Until then you can restore it, and it goes on using storage
          in its account{items && items.length > 0 ? `: ${formatBytes(total)} now` : ''}. If you set a shorter time for the bin in MEGA itself, MEGA deletes
          it earlier.
        </p>
      </div>
      {error && <p className="text-sm text-red-400">{error}</p>}
      {!items && !error && <p className="text-sm text-slate-400">Loading…</p>}
      {items?.length === 0 && <p className="text-sm text-slate-400">The trash is empty.</p>}
      {items && items.length > 0 && (
        <div className="overflow-x-auto border border-slate-700 rounded-lg">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-400 bg-slate-900">
              <tr>
                <th className="px-3 py-2 font-medium">Name</th>
                <th className="px-3 py-2 font-medium">Was in</th>
                <th className="px-3 py-2 font-medium text-right">Size</th>
                <th className="px-3 py-2 font-medium">Deleted on</th>
                <th className="px-3 py-2 font-medium">Deleted for good on</th>
                <th className="px-3 py-2">
                  <span className="sr-only">Restore</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const account = accounts.find((a) => a.id === i.accountId);
                const folder = i.path.split('/').slice(0, -1).join('/');
                return (
                  <tr key={i.id} className="border-t border-slate-800 align-top">
                    <td className="px-3 py-2 break-words max-w-xs">
                      {i.isFolder ? '📁' : '📄'} {i.name}
                    </td>
                    <td className="px-3 py-2 break-words max-w-xs text-slate-300">
                      {PROVIDER_NAMES[account?.providerId ?? ''] ?? ''}
                      {folder ? `/${folder}` : ', top folder'}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap tabular-nums">
                      {formatBytes(i.size)}
                      {i.isFolder && <div className="text-xs text-slate-400">{formatCount(i.files)} files</div>}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums">{formatIST(i.deletedAt)}</td>
                    <td className="px-3 py-2 whitespace-nowrap tabular-nums">{formatIST(i.purgeAt)}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        className="px-3 py-1 rounded bg-slate-700 hover:bg-slate-600 text-xs disabled:opacity-40"
                        disabled={busy !== null}
                        onClick={() => void restore(i)}
                      >
                        {busy === i.id ? 'Restoring…' : 'Restore'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
