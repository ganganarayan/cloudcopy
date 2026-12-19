import { useCallback, useEffect, useState } from 'react';
import { api, type PendingUser } from './api.js';

/** Shown to the super admin only while someone is waiting. */
export function AccessRequests({ onToast }: { onToast: (s: string) => void }) {
  const [users, setUsers] = useState<PendingUser[]>([]);
  const load = useCallback(() => api.pendingUsers().then(setUsers).catch(() => {}), []);

  useEffect(() => {
    void load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  if (users.length === 0) return null;

  const decide = async (u: PendingUser, action: 'approve' | 'decline') => {
    try {
      await api.decideUser(u.id, action);
      onToast(action === 'approve' ? `${u.email} can now sign in` : `${u.email} was declined`);
    } catch (e) {
      onToast((e as Error).message);
    }
    void load();
  };

  return (
    <section>
      <h2 className="text-sm font-semibold text-slate-400 uppercase mb-3">Access requests</h2>
      <ul className="border border-slate-700 rounded-lg divide-y divide-slate-800">
        {users.map((u) => (
          <li key={u.id} className="p-3 flex flex-wrap items-center justify-between gap-3 text-sm">
            <div className="min-w-0">
              <div className="truncate">{u.displayName}</div>
              <div className="truncate text-slate-400">{u.email}</div>
            </div>
            <div className="flex gap-2">
              <button className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500" onClick={() => void decide(u, 'approve')}>
                Approve
              </button>
              <button className="px-3 py-1.5 rounded bg-slate-700 hover:bg-slate-600" onClick={() => void decide(u, 'decline')}>
                Decline
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
