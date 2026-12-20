import { useEffect, useId, useRef, type ReactNode } from 'react';

/** A question in the middle of the page. Escape and the Cancel button close it. */
export function Dialog({ title, onClose, children, actions }: { title: string; onClose: () => void; children: ReactNode; actions: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      className="m-auto w-[min(40rem,calc(100vw-2rem))] max-h-[85vh] overflow-auto rounded-xl border border-slate-600 bg-slate-900 text-slate-100 p-5 backdrop:bg-black/60"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2 id={id} className="text-base font-semibold mb-3 break-words">
        {title}
      </h2>
      <div className="text-sm text-slate-300 space-y-3">{children}</div>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" className="px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-sm" onClick={onClose}>
          Cancel
        </button>
        {actions}
      </div>
    </dialog>
  );
}
