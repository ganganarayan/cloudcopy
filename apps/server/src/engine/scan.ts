import type { CloudObject, CloudProvider } from '@cloudcopy/provider-sdk';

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
}

export interface ScanResult {
  files: ScannedFile[];
  /** Folders with nothing in them, so they can be recreated too. */
  emptyDirs: string[][];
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
  provider: CloudProvider,
  selection: SelectionEntry[],
  recurse = true,
): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const emptyDirs: string[][] = [];

  const add = (f: CloudObject, dirs: string[]) => {
    const name = nameOf(f);
    files.push({
      sourceNodeId: f.id,
      sourcePath: [...dirs, name].join('/'),
      name,
      dirs,
      sizeBytes: f.size,
      modified: f.modified?.getTime(),
    });
  };

  async function walkFolder(folderId: string, dirs: string[]): Promise<void> {
    const [children, folders] = await Promise.all([provider.listFiles(folderId), provider.listFolders(folderId)]);
    for (const f of children) add(f, dirs);
    if (children.length === 0 && folders.length === 0) emptyDirs.push(dirs);
    if (recurse) {
      for (const d of folders) await walkFolder(d.id, [...dirs, nameOf(d)]);
    }
  }

  for (const entry of selection) {
    if (entry.isFolder) {
      const meta = await provider.getMetadata(entry.nodeId).catch(() => null);
      const name = meta?.name || entry.path.split('/').filter(Boolean).pop();
      await walkFolder(entry.nodeId, name ? [name] : []);
    } else {
      add(await provider.getMetadata(entry.nodeId), []);
    }
  }
  return { files, emptyDirs };
}
