import { useEffect, useState } from 'react';
import { api, type User } from './api.js';

/** Hosts of AI apps people know. Any other address gets a warning. */
const KNOWN = ['claude.ai', 'claude.com', 'chatgpt.com'];
const isOwnComputer = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);

/** An AI app sends the user here to ask for access to Cloud Copy. */
export function ConnectPage({ user }: { user: User }) {
  const [asking] = useState(() => Object.fromEntries(new URLSearchParams(location.search)));
  const [app, setApp] = useState<{ name: string; host: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.mcpAsking(asking).then(setApp, (e: Error) => setError(e.message));
  }, [asking]);

  const decide = async (allow: boolean) => {
    setBusy(true);
    try {
      location.href = await api.mcpDecide(asking, allow);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-4 border border-slate-700 rounded-lg p-6 bg-slate-900/40 text-sm">
        <h1 className="text-lg font-semibold break-words">{app ? `Let ${app.name} use Cloud Copy?` : 'Connect an AI app'}</h1>
        {error && (
          <p role="alert" className="text-red-400">
            {error}
          </p>
        )}
        {!app && !error && <p className="text-slate-400">Loading…</p>}
        {app && (
          <>
            <p className="text-slate-300">
              You are signed in as <span className="text-white break-all">{user.email}</span>. The app will be able to:
            </p>
            <ul className="list-disc pl-5 space-y-1 text-slate-300">
              <li>see your connected accounts, folders and file names</li>
              <li>make folders and copy files between your accounts</li>
              <li>replace files that already exist, when you choose that for a transfer (the old ones go to the trash)</li>
              <li>pause, resume, retry and cancel transfers</li>
            </ul>
            <p className="text-slate-400">It cannot delete your originals, see your passwords or change your settings. You can disconnect it in Settings at any time.</p>
            {isOwnComputer(app.host) ? (
              <p className="text-slate-400">Access goes to an app on this computer. Allow it only if you started this yourself just now.</p>
            ) : (
              <p className={KNOWN.includes(app.host) ? 'text-slate-400' : 'text-amber-400'}>
                Access goes to <span className="font-mono break-all">{app.host}</span>.
                {!KNOWN.includes(app.host) && ' Cloud Copy does not know this address. Allow it only if you trust it.'}
              </p>
            )}
            <div className="flex gap-2">
              <button
                className="flex-1 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-medium disabled:opacity-40"
                disabled={busy}
                onClick={() => void decide(true)}
              >
                Allow
              </button>
              <button
                className="flex-1 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40"
                disabled={busy}
                onClick={() => void decide(false)}
              >
                Do not allow
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
