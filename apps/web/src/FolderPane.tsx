import { useCallback, useEffect, useState, type DragEvent } from 'react';
import { api, formatBytes, type Account, type Entry } from './api.js';

interface Crumb {
  /** undefined is the top folder of the account. */
  id: string | undefined;
  name: string;
}

export interface Selected {
  nodeId: string;
  name: string;
  path: string;
  isFolder: boolean;
  /** Unknown for Google Drive folders. */
  size?: number;
  /** Folders it lies in, so a file inside a selected folder is not selected twice. */
  ancestors: string[];
}

export interface Target {
  id: string;
  path: string;
}

type Listing = { folders: Entry[]; files: Entry[] } | { error: string } | 'loading';

const ROOT = 'root';
const keyOf = (id: string | undefined) => id ?? ROOT;

interface Props {
  account: Account;
  selected: Map<string, Selected>;
  onSelect: (next: Map<string, Selected>) => void;
  /** The open folder is where files from the other side arrive. */
  onFolder: (target: Target) => void;
  onDragItems: (items: Selected[] | null) => void;
  /** This side receives the files: one folder can be ticked, and they go into it. */
  receives: boolean;
  /** Something from the other side is being dragged. */
  canDrop: boolean;
  onDropInto: (target: Target) => void;
}

/** One side of the transfer: a folder tree to look around, select, drag from and drop on. */
export function FolderPane({ account, selected, onSelect, onFolder, onDragItems, receives, canDrop, onDropInto }: Props) {
  const [crumbs, setCrumbs] = useState<Crumb[]>([{ id: undefined, name: account.label }]);
  const [history, setHistory] = useState<Crumb[][]>([]);
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [over, setOver] = useState<string | null>(null);

  const current = crumbs[crumbs.length - 1]!;
  const currentKey = keyOf(current.id);

  const load = useCallback(
    (id: string | undefined, fresh = false) => {
      const put = (l: Listing) => setListings((all) => ({ ...all, [keyOf(id)]: l }));
      put('loading');
      return api.browse(account.id, id, fresh).then(put, (e: Error) => put({ error: e.message }));
    },
    [account.id],
  );

  useEffect(() => {
    if (!listings[currentKey]) void load(current.id);
    onFolder({ id: currentKey, path: pathOf(crumbs) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey]);

  const go = (next: Crumb[]) => {
    setHistory((h) => [...h, crumbs]);
    setCrumbs(next);
  };
  const back = () => {
    const last = history[history.length - 1];
    if (!last) return;
    setHistory((h) => h.slice(0, -1));
    setCrumbs(last);
  };
  const refresh = async () => {
    const open = [...new Set([currentKey, ...expanded])].filter((k) => listings[k]);
    // The first call makes the server read the account again, the others then see the same.
    await load(open[0] === ROOT ? undefined : open[0], true);
    for (const k of open.slice(1)) void load(k === ROOT ? undefined : k);
  };
  const toggleOpen = (id: string) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else {
      next.add(id);
      const l = listings[id];
      if (!l || (l !== 'loading' && 'error' in l)) void load(id);
    }
    setExpanded(next);
  };
  const jumpTo = async (folderId: string) => {
    const path = await api.folderPath(account.id, folderId);
    go([{ id: undefined, name: account.label }, ...path]);
  };

  const toItem = (e: Entry, parents: Crumb[]): Selected => ({
    nodeId: e.id,
    name: e.name,
    path: [...parents.slice(1).map((c) => c.name), e.name].join('/'),
    isFolder: e.isFolder,
    size: e.size,
    ancestors: parents.flatMap((c) => c.id ?? []),
  });
  const toggleSelect = (item: Selected) => {
    const next = new Map(selected);
    if (!next.delete(item.nodeId)) {
      for (const [id, s] of next) if (s.ancestors.includes(item.nodeId)) next.delete(id);
      next.set(item.nodeId, item);
    }
    onSelect(next);
  };

  const dropOn = (target: Target) =>
    canDrop
      ? {
          onDragOver: (e: DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'copy';
            if (over !== target.id) setOver(target.id);
          },
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setOver(null);
            onDropInto(target);
          },
        }
      : {};

  const row = (e: Entry, parents: Crumb[], depth: number) => {
    const item = toItem(e, parents);
    const covered = !receives && item.ancestors.some((id) => selected.has(id));
    const isSelected = selected.has(e.id);
    const isTarget = receives && isSelected;
    const greyed = receives && (!e.isFolder || (selected.size > 0 && !isSelected));
    const here = [...parents, { id: e.id, name: e.name }];
    const isOpen = e.isFolder && expanded.has(e.id);
    return (
      <li key={e.id}>
        <div
          draggable={!e.unavailable}
          onDragStart={(ev) => {
            ev.dataTransfer.effectAllowed = 'copy';
            ev.dataTransfer.setData('text/plain', e.name); // Firefox needs some data
            onDragItems(!receives && (isSelected || covered) ? [...selected.values()] : [item]);
          }}
          onDragEnd={() => onDragItems(null)}
          {...(e.isFolder ? dropOn({ id: e.id, path: pathOf(here) }) : {})}
          className={`flex items-center gap-2 pr-3 py-1 hover:bg-slate-800/60 ${
            canDrop && over === e.id ? 'bg-emerald-900/50 ring-1 ring-inset ring-emerald-500' : isTarget ? 'bg-emerald-950/60' : isSelected || covered ? 'bg-sky-950/50' : ''
          }`}
          style={{ paddingLeft: 8 + depth * 20 }}
        >
          {e.hasSubfolders ? (
            <button
              className="w-5 h-5 shrink-0 rounded border border-slate-600 bg-slate-800 hover:bg-slate-700 text-sm leading-none"
              aria-expanded={isOpen}
              aria-label={`${isOpen ? 'Close' : 'Open'} ${e.name} here`}
              onClick={() => toggleOpen(e.id)}
            >
              {isOpen ? '-' : '+'}
            </button>
          ) : (
            <span className="w-5 shrink-0" />
          )}
          <input
            type="checkbox"
            className="shrink-0 disabled:opacity-30 disabled:cursor-not-allowed"
            title={greyed ? (e.isFolder ? 'Only one folder can receive the files. Untick the other one first.' : 'Files cannot receive other files') : undefined}
            aria-label={receives && e.isFolder ? `Copy into ${e.name}` : `Select ${e.name}`}
            checked={isSelected || covered}
            disabled={covered || greyed || !!e.unavailable}
            onChange={() => toggleSelect(item)}
          />
          {e.isFolder ? (
            <button className="flex-1 min-w-0 text-left flex items-center gap-2" title={`Open ${e.name}`} onClick={() => go(here)}>
              <span>📁</span>
              <span className={`truncate ${greyed ? 'text-slate-500' : ''}`}>{e.name}</span>
            </button>
          ) : (
            <span className={`flex-1 min-w-0 flex items-center gap-2 ${e.unavailable ? 'text-slate-500' : ''}`} title={e.unavailable ?? e.name}>
              <span>📄</span>
              <span className="truncate">{e.name}</span>
            </span>
          )}
          {isTarget && <span className="text-emerald-400 text-xs shrink-0">copy into this</span>}
          <span className="text-slate-400 text-xs tabular-nums shrink-0">
            {e.unavailable ? 'Google only' : e.size !== undefined ? formatBytes(e.size) : ''}
          </span>
        </div>
        {isOpen && children(e.id, here, depth + 1)}
      </li>
    );
  };

  const children = (key: string, parents: Crumb[], depth: number) => {
    const l = listings[key];
    const note = (text: string, color = 'text-slate-400') => (
      <p className={`py-1.5 text-sm ${color}`} style={{ paddingLeft: 12 + depth * 20 }}>
        {text}
      </p>
    );
    if (!l || l === 'loading') {
      return note(key === ROOT && account.providerId === 'mega' ? 'Loading… The first time, MEGA can take up to a minute for a large account.' : 'Loading…');
    }
    if ('error' in l) return note(l.error, 'text-red-400');
    if (l.folders.length + l.files.length === 0) return note('Empty folder');
    return <ul className="text-sm">{[...l.folders, ...l.files].map((e) => row(e, parents, depth))}</ul>;
  };

  const toolBtn = 'px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-xs disabled:opacity-40 disabled:hover:bg-slate-700';

  return (
    <div
      className={`flex flex-col h-full border rounded-lg overflow-hidden bg-slate-900/40 ${canDrop ? 'border-emerald-600' : 'border-slate-700'}`}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(null)}
    >
      <div className="px-3 py-2 border-b border-slate-700 space-y-2">
        <div className="flex items-center gap-1.5">
          <button className={toolBtn} disabled={history.length === 0} onClick={back}>
            ← Back
          </button>
          <button className={toolBtn} disabled={crumbs.length === 1} onClick={() => go(crumbs.slice(0, -1))}>
            ↑ Up
          </button>
          <button className={`${toolBtn} ml-auto`} onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        <div className="flex items-center gap-1 text-sm flex-wrap">
          {crumbs.map((c, i) => (
            <span key={`${i}:${c.id}`} className="flex items-center gap-1 min-w-0">
              {i > 0 && <span className="text-slate-600">/</span>}
              <button
                className={`truncate max-w-[12rem] ${i === crumbs.length - 1 ? 'font-medium' : 'text-slate-400 hover:text-sky-400'}`}
                disabled={i === crumbs.length - 1}
                onClick={() => go(crumbs.slice(0, i + 1))}
              >
                {c.name}
              </button>
            </span>
          ))}
        </div>
      </div>

      <FolderFinder account={account} onOpen={jumpTo} />

      <div
        className={`flex-1 overflow-auto ${canDrop && over === currentKey ? 'bg-emerald-900/30' : ''}`}
        {...dropOn({ id: currentKey, path: pathOf(crumbs) })}
      >
        {children(currentKey, crumbs, 0)}
      </div>
    </div>
  );
}

const pathOf = (crumbs: Crumb[]) => crumbs.map((c) => c.name).join('/');

/** Parse a Google Drive folder link (or a raw folder ID) into an ID, else null. */
function parseDriveId(input: string): string | null {
  const m = input.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1]!;
  const raw = input.trim();
  if (/^[a-zA-Z0-9_-]{20,}$/.test(raw)) return raw;
  return null;
}

/**
 * Find a folder anywhere in the account by name, also one that is not under the top
 * folder, such as Google Drive "Computers" (My Laptop). Drive links and ids work too.
 */
function FolderFinder({ account, onOpen }: { account: Account; onOpen: (id: string) => Promise<void> }) {
  const isDrive = account.providerId === 'gdrive';
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Entry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await work();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const open = (id: string) =>
    run(async () => {
      await onOpen(id);
      setResults(null);
      setQ('');
    });
  const go = () => {
    const input = q.trim();
    if (!input) return;
    const driveId = isDrive ? parseDriveId(input) : null;
    void (driveId ? open(driveId) : run(async () => setResults(await api.searchFolders(account.id, input))));
  };

  return (
    <div className="px-3 py-2 border-b border-slate-700 relative">
      <div className="flex gap-2">
        <input
          className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs"
          aria-label="Find a folder"
          placeholder={isDrive ? 'Find a folder by name, or paste a Drive link' : 'Find a folder by name'}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && go()}
        />
        <button className="px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-xs disabled:opacity-40" disabled={busy} onClick={go}>
          {busy ? '…' : 'Find'}
        </button>
      </div>
      {err && <div className="text-red-400 text-xs mt-1">{err}</div>}
      {results && (
        <div className="absolute left-3 right-3 top-full mt-1 z-20 bg-slate-900 border border-slate-700 rounded-lg shadow-xl max-h-64 overflow-auto">
          <div className="flex items-center justify-between px-2 py-1 text-xs text-slate-400 border-b border-slate-800">
            <span>{results.length === 1 ? '1 folder' : `${results.length} folders`}</span>
            <button className="hover:text-slate-200" aria-label="Close results" onClick={() => setResults(null)}>
              ✕
            </button>
          </div>
          {results.length === 0 && <div className="px-2 py-2 text-xs text-slate-400">No folders found</div>}
          {results.map((f) => (
            <button
              key={f.id}
              className="w-full text-left px-2 py-1.5 text-xs hover:bg-slate-800 flex items-center gap-2"
              onClick={() => void open(f.id)}
            >
              <span>📁</span>
              <span className="truncate">{f.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
