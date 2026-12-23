import { useEffect, useState } from 'react';
import { api, formatBytes, PROVIDER_NAMES, type Account, type DuplicateReport, type IndexStatus, type TransferOptions } from './api.js';
import { DuplicateDialog } from './DuplicateDialog.js';
import { FolderPane, type Selected, type Target } from './FolderPane.js';
import { TransferOptionsPanel } from './TransferOptions.js';

type Side = 'left' | 'right';
const SIDES: Side[] = ['left', 'right'];
const other = (s: Side): Side => (s === 'left' ? 'right' : 'left');
const PROVIDER: Record<Side, string> = { left: 'mega', right: 'gdrive' };

interface Props {
  accounts: Account[];
  index: IndexStatus[];
  /** Files have changed: look at the state of the lists again. */
  onIndex: () => void;
  options: TransferOptions;
  onOptions: (o: TransferOptions) => void;
  onStarted: () => void;
  onError: (message: string) => void;
}

/** MEGA on the left, Google Drive on the right. Files go either way: by drag and drop, or with the button. */
export function TransferPanel({ accounts, index, onIndex, options, onOptions, onStarted, onError }: Props) {
  const [accountId, setAccountId] = useState<Record<Side, string>>({ left: '', right: '' });
  const [selected, setSelected] = useState<Record<Side, Map<string, Selected>>>({ left: new Map(), right: new Map() });
  /** The folder ticked on a side while that side receives. Kept apart, so turning the arrow never mixes the two. */
  const [into, setInto] = useState<Record<Side, Map<string, Selected>>>({ left: new Map(), right: new Map() });
  const [folder, setFolder] = useState<Record<Side, Target | null>>({ left: null, right: null });
  const [from, setFrom] = useState<Side>('left');
  const [drag, setDrag] = useState<{ side: Side; items: Selected[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<{ source: Side; items: Selected[]; target: Target; reports: DuplicateReport[]; label?: string } | null>(null);
  /** Copy what is inside the ticked folders, so the target matches them, instead of the folders themselves. */
  const [inside, setInside] = useState(false);

  const choices = (s: Side) => accounts.filter((a) => a.providerId === PROVIDER[s]);
  const account = (s: Side) => accounts.find((a) => a.id === accountId[s]);

  // Show the first account of each side at once, so there is something to browse.
  useEffect(() => {
    setAccountId((now) => {
      const pick = (s: Side) => (accounts.some((a) => a.id === now[s]) ? now[s] : (choices(s)[0]?.id ?? ''));
      const next = { left: pick('left'), right: pick('right') };
      return next.left === now.left && next.right === now.right ? now : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts]);

  // Only the arrows change the direction: a tick on the receiving side means "copy into this".
  const select = (s: Side, items: Map<string, Selected>) => (s === from ? setSelected : setInto)((all) => ({ ...all, [s]: items }));

  // MEGA gives no checksum to prove a copy is right, so originals in Drive are never deleted.
  const canMove = (s: Side) => s === 'left';
  const moving = canMove(from) && options.operation === 'move';

  /** Looks for duplicates in the lists of both accounts, and asks what to do with them before anything is copied. */
  const check = async (source: Side, picked: Selected[], target: Target | null, unpack = false) => {
    const src = account(source);
    const dst = account(other(source));
    if (!src || !dst || !target || picked.length === 0 || busy) return;
    setBusy(true);
    let items = picked;
    let label: string | undefined;
    if (unpack && picked.some((i) => i.isFolder)) {
      try {
        items = (await Promise.all(picked.map((i) => (i.isFolder ? unpackFolder(src.id, i) : [i])))).flat();
      } catch (e) {
        setBusy(false);
        onError((e as Error).message);
        return;
      }
      if (items.length === 0) {
        setBusy(false);
        onError('The ticked folders are empty.');
        return;
      }
      const first = picked[0]!;
      label = `What is inside ${first.name}${picked.length > 1 ? ` and ${picked.length - 1} more` : ''}`;
    }
    // Without a list the transfer still looks in the destination folder itself.
    const reports = await api
      .checkDuplicates({ sourceAccountId: src.id, destAccountId: dst.id, ids: items.map((i) => i.nodeId), destFolderId: target.id })
      .catch(() => null);
    setBusy(false);
    if (reports && reports.length > 0) setFound({ source, items, target, reports, label });
    else await start(source, items, target, options, label);
  };

  /** The folders and files right inside a folder, as if each had been ticked. */
  const unpackFolder = async (accountId: string, f: Selected): Promise<Selected[]> => {
    const { folders, files } = await api.browse(accountId, f.nodeId);
    return [...folders, ...files]
      .filter((e) => !e.unavailable)
      .map((e) => ({
        nodeId: e.id,
        name: e.name,
        path: `${f.path}/${e.name}`,
        isFolder: e.isFolder,
        size: e.size,
        files: e.files,
        ancestors: [...f.ancestors, f.nodeId],
      }));
  };

  const start = async (source: Side, items: Selected[], target: Target, options: TransferOptions, label?: string) => {
    const src = account(source);
    const dst = account(other(source));
    if (!src || !dst) return;
    const operation = canMove(source) ? options.operation : 'copy';
    if (
      operation === 'move' &&
      !window.confirm(
        `Move deletes each original from ${PROVIDER_NAMES[src.providerId]} once its copy has been checked.\n\nThis cannot be undone. Continue?`,
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      const more = items.length > 1 ? ` and ${items.length - 1} more` : '';
      await api.createJob({
        name: label ?? `${items[0]!.name}${more}`,
        sourceAccountId: src.id,
        destAccountId: dst.id,
        sourceSelection: items.map(({ nodeId, path, isFolder }) => ({ nodeId, path, isFolder })),
        destFolderId: target.id,
        destFolderPath: target.path,
        options: { ...options, operation },
      });
      setSelected((all) => ({ ...all, [source]: new Map() }));
      onStarted();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const chosen = [...selected[from].values()];
  const known = chosen.reduce((a, i) => a + (i.size ?? 0), 0);
  const unknown = chosen.some((i) => i.size === undefined);
  const size = unknown ? `${known > 0 ? `${formatBytes(known)} plus ` : ''}folders that have not been scanned yet` : formatBytes(known);
  const to = other(from);

  // Where it goes: the folder ticked on the receiving side, otherwise the one that is open there.
  const ticked = [...into[to].values()][0];
  const target: Target | null = ticked ? { id: ticked.nodeId, path: `${account(to)?.label ?? ''}/${ticked.path}` } : folder[to];
  const name = (s: Side) => PROVIDER_NAMES[PROVIDER[s]];

  const pane = (s: Side) => {
    const a = account(s);
    return (
      <div className="space-y-2 min-w-0">
        <select
          aria-label={`${name(s)} account`}
          className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1.5 text-sm"
          value={accountId[s]}
          onChange={(e) => {
            setAccountId((now) => ({ ...now, [s]: e.target.value }));
            setSelected((all) => ({ ...all, [s]: new Map() }));
            setInto((all) => ({ ...all, [s]: new Map() }));
          }}
        >
          <option value="">Select a {name(s)} account…</option>
          {choices(s).map((c) => (
            <option key={c.id} value={c.id}>
              {name(s)}: {c.label}
            </option>
          ))}
        </select>
        <div className="h-[28rem]">
          {a ? (
            <FolderPane
              key={a.id}
              account={a}
              selected={s === from ? selected[s] : into[s]}
              onSelect={(items) => select(s, items)}
              onFolder={(t) => setFolder((f) => ({ ...f, [s]: t }))}
              onDragItems={(items) => setDrag(items && { side: s, items })}
              receives={s === to}
              version={index.find((i) => i.accountId === a.id)?.finishedAt ?? null}
              onIndex={onIndex}
              onToast={onError}
              onGone={(ids) => {
                const keep = (all: Record<Side, Map<string, Selected>>) => ({
                  ...all,
                  [s]: new Map([...all[s]].filter(([id, i]) => !ids.includes(id) && !i.ancestors.some((x) => ids.includes(x)))),
                });
                setSelected(keep);
                setInto(keep);
              }}
              canDrop={drag !== null && drag.side !== s}
              onDropInto={(target) => {
                if (drag) void check(drag.side, drag.items, target);
                setDrag(null);
              }}
            />
          ) : (
            <div className="h-full border border-dashed border-slate-700 rounded-lg flex items-center justify-center text-slate-400 text-sm">
              Connect a {name(s)} account above to browse it
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        {pane('left')}
        <div className="flex md:flex-col items-center justify-center gap-3">
          <div className="flex gap-2" role="group" aria-label="Direction">
            {SIDES.map((s) => (
              <button
                key={s}
                aria-pressed={from === s}
                aria-label={`From ${name(s)} to ${name(other(s))}`}
                title={`From ${name(s)} to ${name(other(s))}`}
                className={`w-11 h-11 rounded-lg border text-xl ${
                  from === s ? 'bg-sky-600 border-sky-500' : 'bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700'
                }`}
                onClick={() => setFrom(s)}
              >
                {s === 'left' ? '→' : '←'}
              </button>
            ))}
          </div>
          <button
            className={`px-5 py-2.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed font-medium ${
              moving ? 'bg-orange-600 hover:bg-orange-500' : 'bg-sky-600 hover:bg-sky-500'
            }`}
            disabled={chosen.length === 0 || !account(to) || !target || busy}
            onClick={() => void check(from, chosen, target, inside)}
          >
            {busy ? 'Checking…' : moving ? 'Move' : 'Transfer'}
          </button>
        </div>
        {pane('right')}
      </div>

      <p className="mt-3 text-sm text-slate-300" aria-live="polite">
        {chosen.length === 0 ? (
          ticked ? (
            <>
              Copies into <span className="font-medium">{target?.path}</span>. Now tick what to copy in {name(from)}. To copy from {name(to)}{' '}
              instead, press {to === 'left' ? '→' : '←'}.
            </>
          ) : (
            <>
              In {name(from)}, tick what to copy. In {name(to)}, tick the folder to copy into. Then press Transfer. Or drag files to the other side.
            </>
          )
        ) : (
          <>
            <span className="font-medium">
              {chosen.length === 1 ? '1 item' : `${chosen.length} items`}, {size}
            </span>{' '}
            from {name(from)} into <span className="font-medium">{target?.path ?? `${name(to)} (choose an account)`}</span>
          </>
        )}
      </p>
      {chosen.some((i) => i.isFolder) && (
        <label className="mt-2 flex items-start gap-2 text-sm text-slate-300">
          <input type="checkbox" className="mt-1" checked={inside} onChange={(e) => setInside(e.target.checked)} />
          <span>
            Copy what is inside the ticked {chosen.filter((i) => i.isFolder).length === 1 ? 'folder' : 'folders'}, not the folder itself, so{' '}
            {target?.path ?? 'the target'} ends up matching it. Files that are there already follow the choice below.
          </span>
        </label>
      )}

      {found && (
        <DuplicateDialog
          reports={found.reports}
          target={found.target.path}
          policy={options.conflictPolicy}
          others={found.items.length - found.reports.length}
          onClose={() => setFound(null)}
          onGo={(conflictPolicy, leaveOut) => {
            const twice = new Set(found.reports.map((r) => r.id));
            const items = leaveOut ? found.items.filter((i) => !twice.has(i.nodeId)) : found.items;
            setFound(null);
            void start(found.source, items, found.target, { ...options, conflictPolicy }, found.label);
          }}
        />
      )}

      <div className="mt-5">
        <TransferOptionsPanel value={options} onChange={onOptions} from={name(from)} to={name(to)} canMove={canMove(from)} />
      </div>
    </>
  );
}
