import { useState } from 'react';
import { formatBytes, formatCount, type Comparison, type ConflictPolicy, type DuplicateReport } from './api.js';
import { Dialog } from './Dialog.js';

const POLICIES: { id: ConflictPolicy; label: string }[] = [
  { id: 'skip', label: 'Skip files that are already there, copy the rest' },
  { id: 'skip_if_same_size', label: 'Skip files that are there with the same size, keep both when the size differs' },
  { id: 'replace_older', label: 'Update: replace a file only when the new one is newer' },
  { id: 'overwrite', label: 'Replace files that are already there (the old ones go to the bin)' },
  { id: 'rename', label: 'Keep both: copy everything, with a new name like file (1).pdf' },
  { id: 'ask', label: 'Ask me for each file that is already there' },
];

/** How much of it is there already, in words. */
function verdict(c: Comparison): { text: string; color: string } {
  if (c.different === 0 && c.missing === 0) return { text: 'complete copy', color: 'text-amber-300' };
  const parts = [
    c.same > 0 && `${formatCount(c.same)} the same`,
    c.different > 0 && `${formatCount(c.different)} different`,
    c.missing > 0 && `${formatCount(c.missing)} not there yet`,
  ].filter(Boolean);
  return { text: parts.join(', '), color: 'text-slate-300' };
}

interface Props {
  reports: DuplicateReport[];
  target: string;
  policy: ConflictPolicy;
  /** How many chosen items have no duplicate. */
  others: number;
  onGo: (policy: ConflictPolicy, leaveOut: boolean) => void;
  onClose: () => void;
}

export function DuplicateDialog({ reports, target, policy, others, onGo, onClose }: Props) {
  const [choice, setChoice] = useState(policy);
  const there = reports.some((r) => r.there);
  const button = 'px-4 py-2 rounded-lg text-sm font-medium';
  return (
    <Dialog
      title={reports.length === 1 ? `"${reports[0]!.name}" already exists` : `${reports.length} of the chosen items already exist`}
      onClose={onClose}
      actions={
        <>
          {others > 0 && (
            <button type="button" className={`${button} bg-slate-700 hover:bg-slate-600`} onClick={() => onGo(choice, true)}>
              Leave these out, copy the other {others}
            </button>
          )}
          <button type="button" className={`${button} bg-sky-600 hover:bg-sky-500`} onClick={() => onGo(choice, false)}>
            {there ? 'Transfer' : 'Transfer anyway'}
          </button>
        </>
      }
    >
      <ul className="divide-y divide-slate-800 border-y border-slate-800">
        {reports.map((r) => (
          <li key={r.id} className="py-2">
            <div className="font-medium break-words">
              {r.isFolder ? '📁' : '📄'} {r.name}
              {r.isFolder && <span className="ml-2 font-normal text-slate-400">{formatCount(r.files)} files</span>}
            </div>
            {r.there && (
              <div className="ml-6">
                Already in <span className="break-words">{target}</span>: <span className={verdict(r.there).color}>{verdict(r.there).text}</span>
              </div>
            )}
            {r.elsewhere.map((e) => (
              <div key={e.path} className="ml-6 text-slate-400">
                Also at <span className="text-slate-300 break-words">{e.path}</span>, {formatBytes(e.size)}:{' '}
                <span className={verdict(e).color}>{verdict(e).text}</span>
              </div>
            ))}
          </li>
        ))}
      </ul>
      {there ? (
        <fieldset className="space-y-1.5">
          <legend className="font-medium mb-1.5">What to do with files that are already in {target}?</legend>
          {POLICIES.map((p) => (
            <label key={p.id} className="flex items-start gap-2">
              <input type="radio" name="duplicate-policy" className="mt-1" checked={choice === p.id} onChange={() => setChoice(p.id)} />
              {p.label}
            </label>
          ))}
        </fieldset>
      ) : (
        <p>Nothing with this name is in {target} itself, so a transfer makes a second copy.</p>
      )}
    </Dialog>
  );
}
