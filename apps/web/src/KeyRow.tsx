import { createContext, useContext, useState } from 'react';
import { api, type KeyStep, type SavedKey } from './api.js';

interface SavedKeys {
  keys: SavedKey[];
  /** After a key was disabled, enabled or deleted. */
  onChanged: () => Promise<void>;
  /** After a form saved a new one. */
  refresh: () => void;
  onToast: (s: string) => void;
}
export const SavedKeysContext = createContext<SavedKeys>({ keys: [], onChanged: async () => {}, refresh: () => {}, onToast: () => {} });

/** Safari only copies inside the click itself, so it is handed a promise of the text. */
async function copyLater(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== 'undefined' && 'write' in navigator.clipboard) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      return;
    } catch {
      /* the plain way below */
    }
  }
  await navigator.clipboard.writeText(await text);
}

const button = 'px-3 py-1.5 rounded bg-slate-700 hover:bg-slate-600 disabled:opacity-40';

/** A saved key with its four buttons: view, copy (without showing it), disable or enable, and delete. */
export function KeyRow({ id }: { id: string }) {
  const { keys, onChanged, onToast } = useContext(SavedKeysContext);
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = keys.find((k) => k.id === id);
  if (!key) return null;

  const reveal = async () => (await api.keyAction(id, 'reveal')).value ?? '';
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const view = () => run(async () => setShown(shown === null ? await reveal() : null));
  const copy = () =>
    run(async () => {
      await copyLater(reveal());
      onToast(`${key.label} copied`);
    });
  const change = (step: KeyStep, done: string) =>
    run(async () => {
      if (step === 'delete' && !window.confirm(`Delete ${key.label}? What uses it stops working. This cannot be undone.`)) return;
      await api.keyAction(id, step);
      onToast(`${key.label} ${done}`);
      await onChanged();
    });

  return (
    <div className="text-sm rounded border border-slate-700 bg-slate-800/50 px-3 py-2 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium text-slate-200">{key.label}</span>
        <span className="font-mono break-all min-w-0 text-slate-200">{shown ?? key.mask}</span>
        <span className={key.off ? 'text-amber-400' : 'text-emerald-400'}>{key.off ? 'Disabled' : 'Active'}</span>
      </div>
      <div className="flex flex-wrap gap-2" role="group" aria-label={key.label}>
        <button type="button" className={button} disabled={busy} onClick={() => void view()}>
          {shown === null ? 'View' : 'Hide'}
        </button>
        <button type="button" className={button} disabled={busy} onClick={() => void copy()}>
          Copy
        </button>
        {key.off ? (
          <button type="button" className={button} disabled={busy} onClick={() => void change('enable', 'enabled')}>
            Enable
          </button>
        ) : (
          <button type="button" className={button} disabled={busy} onClick={() => void change('disable', 'disabled')}>
            Disable
          </button>
        )}
        <button type="button" className={`${button} text-red-300`} disabled={busy} onClick={() => void change('delete', 'deleted')}>
          Delete
        </button>
      </div>
    </div>
  );
}
