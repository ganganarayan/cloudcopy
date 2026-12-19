import { useEffect, useState, type FormEvent } from 'react';
import { api, SIGNED_OUT_EVENT, type User } from './api.js';
import { App } from './App.js';

type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'setup' } | { kind: 'login' } | { kind: 'in'; user: User };

/** Shows the app only to someone signed in; otherwise first-time setup or sign-in. */
export function AuthGate() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  const load = () =>
    api
      .authState()
      .then(({ user, needsSetup }) => setState(user ? { kind: 'in', user } : { kind: needsSetup ? 'setup' : 'login' }))
      .catch(() => setState({ kind: 'error' }));

  useEffect(() => {
    void load();
    const onSignedOut = () => setState((s) => (s.kind === 'in' ? { kind: 'login' } : s));
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, []);

  if (state.kind === 'loading') return null;
  if (state.kind === 'error') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 text-sm">
        <p>Could not reach Cloud Copy.</p>
        <button className="px-4 py-2 rounded bg-sky-600 hover:bg-sky-500" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (state.kind === 'in') {
    const signOut = () => void api.logout().then(() => setState({ kind: 'login' }), () => setState({ kind: 'error' }));
    return <App user={state.user} onSignOut={signOut} />;
  }
  return <AuthForm key={state.kind} setup={state.kind === 'setup'} onDone={(user) => setState({ kind: 'in', user })} />;
}

function AuthForm({ setup, onDone }: { setup: boolean; onDone: (user: User) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const get = (name: string) => String(form.get(name) ?? '');
    setBusy(true);
    setError(null);
    try {
      const login = { email: get('email'), password: get('password') };
      onDone(await (setup ? api.setup({ ...login, code: get('code'), displayName: get('displayName') }) : api.login(login)));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 border border-slate-700 rounded-lg p-6 bg-slate-900/40">
        <h1 className="text-lg font-semibold">{setup ? 'Create the super admin' : 'Sign in to Cloud Copy'}</h1>
        {setup && (
          <>
            <p className="text-sm text-slate-400">
              The setup code is printed in the server log when Cloud Copy starts. Existing accounts and jobs move to this login.
            </p>
            <Field name="code" label="Setup code" autoComplete="off" />
            <Field name="displayName" label="Name" autoComplete="name" />
          </>
        )}
        <Field name="email" label="Email" type="email" autoComplete="username" />
        <Field
          name="password"
          label={setup ? 'Password (at least 12 characters)' : 'Password'}
          type="password"
          autoComplete={setup ? 'new-password' : 'current-password'}
          minLength={setup ? 12 : undefined}
        />
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <button className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-medium disabled:opacity-40" disabled={busy}>
          {busy ? 'Please wait…' : setup ? 'Create super admin' : 'Sign in'}
        </button>
        <p className="text-sm text-slate-400">
          Cloud Copy copies files from MEGA to Google Drive.{' '}
          <a className="underline hover:text-slate-200" href="/privacy.html">
            Privacy policy
          </a>
        </p>
      </form>
    </div>
  );
}

function Field(props: { name: string; label: string; type?: string; autoComplete: string; minLength?: number }) {
  const { label, ...input } = props;
  return (
    <label className="block text-sm space-y-1">
      <span className="text-slate-400">{label}</span>
      <input required className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-2 text-base" {...input} />
    </label>
  );
}
