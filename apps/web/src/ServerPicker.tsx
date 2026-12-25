import { useEffect, useState } from 'react';
import { api, formatIST, type ServerList } from './api.js';

const REFRESH_MS = 15_000;

/** Choose which server carries the transfers. The app, its address and the accounts stay the same. */
export function ServerPicker({ onError }: { onError: (message: string) => void }) {
  const [list, setList] = useState<ServerList | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (saving) return; // an answer from before the choice would undo it on the screen
    let current = true;
    const load = () => void api.listServers().then((l) => current && setList(l)).catch(() => {});
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      current = false;
      clearInterval(t);
    };
  }, [saving]);

  if (!list) return null;
  const selected = list.servers.find((s) => s.kind === list.selected);
  const auto = list.selected === 'auto';
  const up = (s: ServerList['servers'][number]) => s.online || s.wakes;

  const choose = async (kind: string) => {
    const before = list;
    setList({ ...list, selected: kind });
    setSaving(true);
    try {
      setList(await api.selectServer(kind));
    } catch (e) {
      setList(before);
      onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-4 space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <label htmlFor="transfer-server" className="text-sm text-slate-400">
          Run transfers on
        </label>
        <select
          id="transfer-server"
          className="bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
          value={list.selected}
          disabled={saving}
          onChange={(e) => void choose(e.target.value)}
        >
          {list.servers.map((s) => (
            <option key={s.kind} value={s.kind}>
              {s.label}
              {s.online ? '' : s.wakes ? ' (asleep)' : ' (not connected)'}
            </option>
          ))}
          <option value="auto">Google, Oracle and Cloudflare, by file size</option>
        </select>
        {auto && (
          <span role="status" className="text-sm flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300">
            {list.servers.filter((s) => s.kind !== 'hostinger').map((s) => (
              <span key={s.kind} className="flex items-center gap-1.5">
                <span aria-hidden="true">{up(s) ? '🟢' : '🟡'}</span>
                {s.label}: {s.online ? 'connected' : s.wakes ? 'asleep, wakes up' : 'not connected'}
              </span>
            ))}
          </span>
        )}
        {selected && (
          <span role="status" className="text-sm flex items-center gap-1.5 text-slate-300">
            <span aria-hidden="true">{selected.online || selected.wakes ? '🟢' : '🟡'}</span>
            {selected.online ? 'Connected' : selected.wakes ? 'Asleep: wakes up when a transfer starts, in about a minute' : 'Not connected right now'}
          </span>
        )}
      </div>
      <p className="text-xs text-slate-400">
        {auto
          ? `For new transfers: these three at once. Files up to ${list.bands.smallMb} MB go through Cloudflare, up to ${list.bands.bigMb} MB on Oracle Cloud, bigger ones on Google Cloud; a route with nothing left in its sizes takes the nearest ones. Cloudflare only carries MEGA to Google Drive: for other pairs Google and Oracle split the files at ${list.bands.bigMb} MB.`
          : list.selected === 'cloudflare' && list.cloudflareStoppedUntil
          ? `Cloudflare's limit for today is reached, so new transfers go through another server until ${formatIST(list.cloudflareStoppedUntil)}.`
          : list.selected === 'cloudflare'
          ? 'For new transfers from MEGA to Google Drive. The files go through a Cloudflare Worker, straight from cloud to cloud.'
          : list.selected === 'hostinger' && list.trafficReached
          ? 'Hostinger has used its traffic for this month, so new transfers go through Google Cloud until the next month starts.'
          : 'For new transfers. Files go straight from cloud to cloud through this server.'}
      </p>
    </div>
  );
}
