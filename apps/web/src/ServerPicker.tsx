import { useEffect, useState } from 'react';
import { api, type ServerList } from './api.js';

/** Choose which cloud server runs the transfer. Switching opens that server's own copy of the app. */
export function ServerPicker({ canEdit, onToast }: { canEdit: boolean; onToast: (s: string) => void }) {
  const [list, setList] = useState<ServerList | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [url, setUrl] = useState('');

  useEffect(() => {
    api.listServers().then(setList).catch(() => {});
  }, []);

  if (!list) return null;
  const missingServer = list.servers.find((s) => s.kind === missing);

  const choose = (kind: string) => {
    setMissing(null);
    if (!kind || kind === list.current) return;
    const server = list.servers.find((s) => s.kind === kind);
    if (server?.url) location.href = server.url;
    else setMissing(kind);
  };

  const save = async () => {
    if (!missing) return;
    try {
      setList(await api.saveServer(missing, url));
      setMissing(null);
      setUrl('');
      onToast('Server address saved. Choose it again to switch.');
    } catch (e) {
      onToast((e as Error).message);
    }
  };

  return (
    <div className="mb-4 space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="transfer-server" className="text-sm text-slate-400">
          Run transfers on
        </label>
        <select
          id="transfer-server"
          className="bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
          value={missing ?? list.current ?? ''}
          onChange={(e) => choose(e.target.value)}
        >
          {!list.current && <option value="">This server</option>}
          {list.servers.map((s) => (
            <option key={s.kind} value={s.kind}>
              {s.label}
              {s.kind === list.current ? ' (in use now)' : s.url ? '' : ' (not set up yet)'}
            </option>
          ))}
        </select>
        <span className="text-xs text-slate-500">Each server has its own sign-in, accounts and transfers.</span>
      </div>
      {missingServer && (
        <div className="rounded-lg border border-slate-700 bg-slate-900 p-3 text-sm space-y-2">
          <p>
            {missingServer.label} has no server address yet. Transfers still run on this server.
          </p>
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <input
                aria-label={`${missingServer.label} address`}
                className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded px-2 py-1.5"
                placeholder="https://"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              <button
                className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-40"
                disabled={!url}
                onClick={save}
              >
                Save address
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
