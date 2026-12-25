import { useEffect, useState, type FormEvent } from 'react';
import { api, SIGNED_OUT_EVENT, type User } from './api.js';
import { App } from './App.js';
import { ConnectPage } from './ConnectPage.js';
import { Landing, SiteFooter } from './Landing.js';
import { PasswordInput } from './PasswordInput.js';

type Mode = 'setup' | 'login' | 'signup' | 'forgot';
type State = { kind: 'loading' } | { kind: 'error' } | { kind: 'home' } | { kind: Mode } | { kind: 'in'; user: User };

/** An AI app asks for access here, see ConnectPage. */
const isConnect = () => location.pathname === '/connect';

/** What a visitor who is not signed in sees at this address. */
function signedOutView(needsSetup: boolean): 'home' | Mode {
  const page = { '/signin': 'login', '/signup': 'signup', '/forgot': 'forgot', '/connect': 'login' }[location.pathname] as Mode | undefined;
  if (!page) return 'home';
  return needsSetup ? 'setup' : page; // nobody can sign in or up before the first super admin exists
}

/** Shows the app only to someone signed in; otherwise the home page, sign-in, sign-up or first-time setup. */
export function AuthGate() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  const load = () =>
    api
      .authState()
      .then(({ user, needsSetup }) => setState(user ? { kind: 'in', user } : { kind: signedOutView(needsSetup) }))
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
  if (state.kind === 'in' && isConnect()) return <ConnectPage user={state.user} />;
  if (state.kind === 'in') {
    const signOut = () =>
      void api.logout().then(
        () => {
          history.replaceState({}, '', '/');
          setState({ kind: 'home' });
        },
        () => setState({ kind: 'error' }),
      );
    return <App user={state.user} onSignOut={signOut} />;
  }
  if (state.kind === 'home') return <Landing />;
  const enter = (user: User) => {
    if (!isConnect()) history.replaceState({}, '', '/');
    setState({ kind: 'in', user });
  };
  if (state.kind === 'forgot') return <ForgotForm onDone={enter} />;
  return <AuthForm key={state.kind} mode={state.kind} onDone={enter} />;
}

const TEXT = {
  setup: { title: 'Create the super admin', button: 'Create super admin' },
  login: { title: 'Sign in to Cloud Copy', button: 'Sign in' },
  signup: { title: 'Sign up for Cloud Copy', button: 'Sign up' },
} as const;

function AuthForm({ mode, onDone }: { mode: Exclude<Mode, 'forgot'>; onDone: (user: User) => void }) {
  const isNew = mode !== 'login';
  const [requested, setRequested] = useState(false);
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
      if (mode === 'signup') {
        await api.signUp({ ...login, displayName: get('displayName') });
        setRequested(true);
        return;
      }
      onDone(await (mode === 'setup' ? api.setup({ ...login, code: get('code'), displayName: get('displayName') }) : api.login(login)));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  if (requested) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div role="status" className="w-full max-w-sm space-y-3 border border-slate-700 rounded-lg p-6 bg-slate-900/40">
          <h1 className="text-lg font-semibold">Request received</h1>
          <p className="text-sm text-slate-300">
            The owner of Cloud Copy approves each new account. Once yours is approved, sign in with the email and password you just chose.
          </p>
          <a className="inline-block text-sm underline hover:text-slate-200" href="/">Back to the home page</a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <div className="flex-1 flex items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 border border-slate-700 rounded-lg p-6 bg-slate-900/40">
        <h1 className="text-lg font-semibold">{TEXT[mode].title}</h1>
        {mode === 'setup' && (
          <>
            <p className="text-sm text-slate-400">
              The setup code is printed in the server log when Cloud Copy starts. Existing accounts and jobs move to this login.
            </p>
            <Field name="code" label="Setup code" autoComplete="off" />
          </>
        )}
        {mode === 'signup' && (
          <p className="text-sm text-slate-400">The owner of Cloud Copy approves each new account before it can be used.</p>
        )}
        {isNew && <Field name="displayName" label="Name" autoComplete="name" />}
        <Field name="email" label="Email" type="email" autoComplete="username" />
        <Field
          name="password"
          label={isNew ? 'Password (at least 12 characters)' : 'Password'}
          type="password"
          autoComplete={isNew ? 'new-password' : 'current-password'}
          minLength={isNew ? 12 : undefined}
        />
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <button className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-medium disabled:opacity-40" disabled={busy}>
          {busy ? 'Please wait…' : TEXT[mode].button}
        </button>
        <p className="text-sm text-slate-400">
          {mode === 'login' && (
            <>
              <a className="underline hover:text-slate-200" href="/forgot">Forgot password?</a>
              <span className="block mt-2">
                New here? <a className="underline hover:text-slate-200" href="/signup">Sign up</a>
              </span>
            </>
          )}
          {mode === 'signup' && (
            <>
              By signing up you accept the <a className="underline hover:text-slate-200" href="/terms.html">terms</a> and{' '}
              <a className="underline hover:text-slate-200" href="/privacy.html">privacy policy</a>. Already have an account?{' '}
              <a className="underline hover:text-slate-200" href="/signin">Sign in</a>
            </>
          )}
        </p>
      </form>
      </div>
      <SiteFooter />
    </div>
  );
}

/** Step 1 asks for a one-time code, step 2 uses it to choose a new password. */
function ForgotForm({ onDone }: { onDone: (user: User) => void }) {
  const [email, setEmail] = useState<string | null>(null);
  const [byEmail, setByEmail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const get = (name: string) => String(form.get(name) ?? '');
    setBusy(true);
    setError(null);
    try {
      if (email === null) {
        setByEmail((await api.forgotPassword(get('email'))).byEmail ?? false);
        setEmail(get('email'));
      } else {
        onDone(await api.resetPassword({ email, code: get('code'), password: get('password') }));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      <div className="flex-1 flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm space-y-4 border border-slate-700 rounded-lg p-6 bg-slate-900/40">
          <h1 className="text-lg font-semibold">{email === null ? 'Forgot password' : 'Choose a new password'}</h1>
          {email === null ? (
            <>
              <p className="text-sm text-slate-400">You get a one-time code, then choose a new password.</p>
              <Field key="email" name="email" label="Email" type="email" autoComplete="username" />
            </>
          ) : (
            <>
              <p role="status" className="text-sm text-slate-400">
                {byEmail
                  ? `If ${email} has an account, a one-time code is on its way to that inbox. Look in spam too.`
                  : `If ${email} has an account, a one-time code is now in the server log, where the owner of Cloud Copy can read it.`}{' '}
                It works once, for 30 minutes.
              </p>
              <Field key="code" name="code" label="One-time code" autoComplete="off" />
              <Field name="password" label="New password (at least 12 characters)" type="password" autoComplete="new-password" minLength={12} />
            </>
          )}
          {error && (
            <p role="alert" className="text-sm text-red-400">
              {error}
            </p>
          )}
          <button className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-medium disabled:opacity-40" disabled={busy}>
            {busy ? 'Please wait…' : email === null ? 'Get a code' : 'Save and sign in'}
          </button>
          <p className="text-sm text-slate-400">
            <a className="underline hover:text-slate-200" href="/signin">Back to sign in</a>
          </p>
        </form>
      </div>
      <SiteFooter />
    </div>
  );
}

function Field(props: { name: string; label: string; type?: string; autoComplete: string; minLength?: number }) {
  const { label, type, ...rest } = props;
  const input = { required: true, className: 'w-full bg-slate-800 border border-slate-700 rounded px-2 py-2 text-base', ...rest };
  return (
    <label className="block text-sm space-y-1">
      <span className="text-slate-400">{label}</span>
      {type === 'password' ? <PasswordInput {...input} /> : <input type={type} {...input} />}
    </label>
  );
}
