import type { CloudObject } from '@cloudcopy/provider-sdk';
import type { ConflictPolicy } from './options.js';
import { uniqueName } from './filter.js';
import type { ScannedFile } from './scan.js';

export interface PlannedFile {
  file: ScannedFile;
  destName: string;
  /** Existing destination files this one replaces, once it has arrived safely. */
  replaces: string[];
  /** Set when the file is not to be transferred. */
  skipReason?: string;
  /** The user has to choose what happens to this one (policy "ask"). */
  conflict?: boolean;
}

/** Clouds round file dates, MEGA to whole seconds. */
const SAME_DATE_MS = 2000;

/**
 * Apply the conflict policy to the files going into ONE destination folder.
 * `existing` is what was there before the job. Each existing file answers for at most
 * one source file, so two source files of the same name are never both dropped
 * because of a single copy. Names match exactly, as in MEGA and Drive.
 */
export function planFolder(files: ScannedFile[], existing: CloudObject[], policy: ConflictPolicy): PlannedFile[] {
  const planned: PlannedFile[] = files.map((file) => ({ file, destName: file.name, replaces: [] }));
  const present = existing.filter((e) => !e.isFolder);

  if (policy === 'rename') {
    const taken = new Set(present.map((e) => e.name.toLowerCase()));
    for (const p of planned) {
      p.destName = uniqueName(p.file.name, taken);
      taken.add(p.destName.toLowerCase());
    }
    return planned;
  }

  const left = new Map<string, CloudObject[]>();
  for (const e of present) {
    const same = left.get(e.name);
    if (same) same.push(e);
    else left.set(e.name, [e]);
  }

  // Pair by size first, so the most likely true copy is the one that counts.
  const open: PlannedFile[] = [];
  const pairs: [PlannedFile, CloudObject][] = [];
  for (const p of planned) {
    const same = left.get(p.file.name);
    const i = same?.findIndex((e) => e.size === p.file.sizeBytes) ?? -1;
    if (same && i >= 0) pairs.push([p, same.splice(i, 1)[0]!]);
    else open.push(p);
  }

  if (policy === 'skip_if_same_size') {
    for (const [p] of pairs) p.skipReason = 'already exists (same size)';
    return planned;
  }

  for (const p of open) {
    const e = left.get(p.file.name)?.shift();
    if (e) pairs.push([p, e]);
  }
  if (policy === 'skip') {
    for (const [p] of pairs) p.skipReason = 'already exists';
    return planned;
  }

  if (policy === 'replace_older') {
    const taken = new Set([...present.map((e) => e.name), ...planned.map((p) => p.destName)].map((n) => n.toLowerCase()));
    for (const [p, e] of pairs) {
      const newer = p.file.modified !== undefined && e.modified !== undefined && p.file.modified > e.modified.getTime() + SAME_DATE_MS;
      if (newer) p.replaces.push(e.id);
      else if (p.file.sizeBytes === e.size) p.skipReason = 'already exists (up to date)';
      else {
        p.destName = uniqueName(p.file.name, taken);
        taken.add(p.destName.toLowerCase());
      }
    }
    return planned;
  }

  // overwrite: every old file of that name is replaced, leftovers go with the last source file.
  for (const [p, e] of pairs) p.replaces.push(e.id);
  const last = new Map(planned.map((p) => [p.file.name, p]));
  for (const [name, rest] of left) last.get(name)?.replaces.push(...rest.map((e) => e.id));
  if (policy === 'ask') for (const p of planned) p.conflict = p.replaces.length > 0;
  return planned;
}
