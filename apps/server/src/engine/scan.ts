import type { CloudObject, CloudProvider } from '@cloudcopy/provider-sdk';
import { withRetry } from './retry.js';

export interface ScannedFile {
  sourceNodeId: string;
  /** For display and filters. Use `dirs` and `name` to place the file: names may contain '/'. */
  sourcePath: string;
  name: string;
  /** Folder names from the selection down to the file. */
  dirs: string[];
  sizeBytes: number;
  /** Epoch ms of last modification, when the provider reports it. */
  modified?: number;
  /** Why the source cannot hand this one over as a file. */
  unavailable?: string;
}

export interface ScanResult {
  files: ScannedFile[];
  /** Folders with nothing in them, so they can be recreated too. */
  emptyDirs: string[][];
  /** Every folder in the tree that has a date, by its place in the tree. */
  folders: ScannedFolder[];
}

export interface ScannedFolder {
  dirs: string[];
  modified: Date;
}

export interface SelectionEntry {
  nodeId: string;
  path: string;
  isFolder: boolean;
}

/** MEGA has no readable name for a node whose key is missing; keep such nodes apart and visible. */
const nameOf = (o: CloudObject) => o.name || `unnamed-${o.id}`;

/**
 * Expand a source selection into a flat list of files, recursing folders.
 * A selected folder keeps its own name at the destination, with its tree below it.
 */
export async function scanSelection(
  provider: Pick<CloudProvider, 'listFiles' | 'listFolders' | 'getMetadata'>,
  selection: SelectionEntry[],
  recurse = true,
): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const emptyDirs: string[][] = [];
  const folderDates = new Map<string, ScannedFolder>();

  const addFolder = (dirs: string[], modified?: Date) => {
    if (dirs.length === 0 || !modified) return;
    const key = JSON.stringify(dirs);
    const seen = folderDates.get(key);
    // Same-named folders share one destination folder: the newest date wins.
    if (!seen || seen.modified < modified) folderDates.set(key, { dirs, modified });
  };

  /** A folder and something inside it may both be selected: each file is copied once. */
  const seenFiles = new Set<string>();

  const add = (f: CloudObject, dirs: string[]) => {
    if (seenFiles.has(f.id)) return;
    seenFiles.add(f.id);
    const name = nameOf(f);
    files.push({
      sourceNodeId: f.id,
      sourcePath: [...dirs, name].join('/'),
      name,
      dirs,
      sizeBytes: f.size,
      modified: f.modified?.getTime(),
      unavailable: f.unavailable,
    });
  };

  async function walkFolder(folderId: string, dirs: string[], modified?: Date): Promise<void> {
    addFolder(dirs, modified);
    const [children, folders] = await Promise.all([
      withRetry(() => provider.listFiles(folderId)),
      withRetry(() => provider.listFolders(folderId)),
    ]);
    for (const f of children) add(f, dirs);
    if (children.length === 0 && folders.length === 0) emptyDirs.push(dirs);
    if (recurse) {
      for (const d of folders) await walkFolder(d.id, [...dirs, nameOf(d)], d.modified);
    }
  }

  // Folders first, so a file that is also selected on its own keeps its place in the tree.
  const ordered = [...selection].sort((a, b) => Number(b.isFolder) - Number(a.isFolder));
  for (const entry of ordered) {
    if (entry.isFolder) {
      const meta = await withRetry(() => provider.getMetadata(entry.nodeId)).catch(() => null);
      const name = meta?.name || entry.path.split('/').filter(Boolean).pop();
      await walkFolder(entry.nodeId, name ? [name] : [], meta?.modified);
    } else {
      add(await withRetry(() => provider.getMetadata(entry.nodeId)), []);
    }
  }
  return { files, emptyDirs, folders: [...folderDates.values()] };
}
