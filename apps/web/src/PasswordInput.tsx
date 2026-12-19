import { useState, type InputHTMLAttributes } from 'react';

/** A password or secret field with an eye button. Every such field in the app uses this. */
export function PasswordInput({ className = '', ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [shown, setShown] = useState(false);
  return (
    <span className="relative block">
      <input {...input} type={shown ? 'text' : 'password'} className={`w-full pr-10 ${className}`} />
      <button
        type="button"
        aria-label={shown ? 'Hide password' : 'Show password'}
        className="absolute inset-y-0 right-0 w-10 flex items-center justify-center text-slate-400 hover:text-slate-200"
        onClick={() => setShown((s) => !s)}
      >
        <svg
          aria-hidden="true"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
          <circle cx="12" cy="12" r="3" />
          {shown && <path d="M3 3l18 18" />}
        </svg>
      </button>
    </span>
  );
}
