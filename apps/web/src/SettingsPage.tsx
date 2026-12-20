import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, formatIST, type GoogleCheck, type McpStatus, type ServerList, type Settings, type TransferOptions } from './api.js';
import { PasswordInput } from './PasswordInput.js';
import { TransferOptionsPanel } from './TransferOptions.js';

const input = 'w-full bg-slate-800 border border-slate-700 rounded px-3 py-2';
const save = 'px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 font-medium disabled:opacity-40';

interface SectionProps {
  onToast: (s: string) => void;
}

export function SettingsPage({ email, onToast, onDefaults }: SectionProps & { email: string; onDefaults: (o: TransferOptions) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.settings().then(setSettings, (e: Error) => setError(e.message));
  }, []);

  if (error) {
    return (
      <p role="alert" className="text-red-400">
        {error}
      </p>
    );
  }
  if (!settings) return <p className="text-slate-400">Loading settings…</p>;
  return (
    <div className="max-w-3xl space-y-8">
      <h2 className="text-xl font-semibold">Settings</h2>
      {settings.google && <GoogleSection saved={settings.google} onToast={onToast} />}
      <DefaultsSection saved={settings.transferDefaults} onToast={onToast} onDefaults={onDefaults} />
      <McpSection onToast={onToast} />
      <PasswordSection email={email} onToast={onToast} />
      {settings.limits && <LimitsSection saved={settings.limits} onToast={onToast} />}
      {settings.limits && <ServersSection onToast={onToast} />}
    </div>
  );
}

function Section({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <section className="border border-slate-700 rounded-lg p-5 bg-slate-900/40 space-y-4">
      <div>
        <h3 className="font-semibold">{title}</h3>
        <p className="text-sm text-slate-400 mt-1">{text}</p>
      </div>
      {children}
    </section>
  );
}

function Labelled({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="text-sm space-y-1">
      <label className="block space-y-1">
        <span className="text-slate-300">{label}</span>
        {children}
      </label>
      {hint && <p className="text-slate-400">{hint}</p>}
    </div>
  );
}

const CHECK: Record<GoogleCheck, { text: string; color: string }> = {
  ok: { text: 'Saved. Google accepts this client ID and secret. You can connect Google Drive now.', color: 'text-emerald-400' },
  rejected: {
    text: 'Saved, but Google does not accept this ID and secret together. Check both. A secret made just now can need a few minutes: then save again.',
    color: 'text-amber-400',
  },
  redirect: {
    text: 'Saved, but Google says the redirect address is not in this client yet. Add it in the Google Cloud console.',
    color: 'text-amber-400',
  },
  unknown: { text: 'Saved. Google could not be asked whether they are right. Connect Google Drive to find out.', color: 'text-amber-400' },
};

function GoogleSection({ saved, onToast }: SectionProps & { saved: NonNullable<Settings['google']> }) {
  const [google, setGoogle] = useState(saved);
  const [clientId, setClientId] = useState(saved.clientId);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<GoogleCheck | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setCheck(null);
    try {
      const r = await api.saveGoogle(clientId.trim(), secret.trim() || undefined);
      setGoogle(r.google);
      setClientId(r.google.clientId);
      setSecret('');
      setCheck(r.check);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const copy = () => navigator.clipboard.writeText(google.redirectUri).then(() => onToast('Redirect address copied'), () => {});

  return (
    <Section title="Google Drive" text="The keys that let Cloud Copy ask for access to a Google Drive. You make them once in the Google Cloud console.">
      <form onSubmit={submit} className="space-y-4">
        <Labelled label="Client ID">
          <input className={input} required autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} />
        </Labelled>
        <Labelled
          label="Client secret"
          hint={
            google.secretMask ? (
              <>
                Saved: <span className="font-mono text-slate-200">{google.secretMask}</span> Leave the field empty to keep it.
              </>
            ) : (
              'No secret saved yet.'
            )
          }
        >
          <PasswordInput
            className={input}
            name="google-client-secret"
            autoComplete="new-password"
            required={!google.secretMask}
            placeholder={google.secretMask ? 'Enter a new secret to replace it' : 'Paste the secret from Google'}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        </Labelled>
        <div className="text-sm space-y-1">
          <div className="text-slate-300">Redirect address</div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono break-all text-slate-200">{google.redirectUri}</span>
            <button type="button" className="px-2 py-1 rounded bg-slate-700 hover:bg-slate-600" onClick={() => void copy()}>
              Copy
            </button>
          </div>
          <p className="text-slate-400">This must be listed under Authorised redirect URIs in your Google client.</p>
        </div>
        <button className={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save Google keys'}
        </button>
        {check && (
          <p role="status" className={`text-sm ${CHECK[check].color}`}>
            {CHECK[check].text}
          </p>
        )}
      </form>
    </Section>
  );
}

function PasswordSection({ email, onToast }: SectionProps & { email: string }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.changePassword(password);
      setPassword('');
      onToast('Password changed. Other browsers have been signed out.');
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Password" text="Set a new password for this Cloud Copy server. You stay signed in here; other browsers are signed out. Connected AI apps stay connected.">
      <form onSubmit={submit} className="space-y-4">
        <Labelled label="Email">
          <input className={input} readOnly name="email" autoComplete="username" value={email} />
        </Labelled>
        <Labelled label="New password" hint="At least 12 characters. Use the eye button to check it before you save.">
          <PasswordInput
            className={input}
            name="new-password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={200}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Labelled>
        <button className={save} disabled={busy}>
          {busy ? 'Saving…' : 'Change password'}
        </button>
      </form>
    </Section>
  );
}

function McpSection({ onToast }: SectionProps) {
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  useEffect(() => {
    api.mcpStatus().then(setMcp, (e: Error) => onToast(e.message));
  }, [onToast]);
  if (!mcp) return null;

  const copy = () => navigator.clipboard.writeText(mcp.url).then(() => onToast('Address copied'), () => {});
  const disconnect = async (id: string) => {
    try {
      await api.mcpDisconnect(id);
      setMcp(await api.mcpStatus());
      onToast('Disconnected');
    } catch (e) {
      onToast((e as Error).message);
    }
  };
  return (
    <Section title="AI apps (MCP)" text="Let Claude or another AI app browse your accounts and start and follow transfers for you. It cannot delete your originals.">
      <div className="text-sm space-y-1">
        <div className="text-slate-300">Server address</div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono break-all text-slate-200">{mcp.url}</span>
          <button type="button" className="px-2 py-1 rounded bg-slate-700 hover:bg-slate-600" onClick={() => void copy()}>
            Copy
          </button>
        </div>
        <p className="text-slate-400">
          In Claude: Settings, Connectors, Add custom connector. Paste this address, then sign in here and press Allow. No key is needed.
        </p>
      </div>
      <div className="text-sm space-y-2">
        <div className="text-slate-300">Connected apps</div>
        {mcp.connections.length === 0 && <p className="text-slate-400">None yet.</p>}
        <ul className="space-y-1">
          {mcp.connections.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-3 bg-slate-800/50 rounded px-3 py-2">
              <span className="min-w-0">
                <span className="block truncate">{c.name}</span>
                <span className="block text-slate-400">
                  Connected {formatIST(c.createdAt)}. {c.lastUsedAt ? `Last used ${formatIST(c.lastUsedAt)}` : 'Not used yet'}
                </span>
              </span>
              <button
                type="button"
                aria-label={`Disconnect ${c.name}`}
                className="shrink-0 px-2 py-1 rounded bg-slate-700 hover:bg-slate-600"
                onClick={() => void disconnect(c.id)}
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}

function DefaultsSection({
  saved,
  onToast,
  onDefaults,
}: SectionProps & { saved: TransferOptions; onDefaults: (o: TransferOptions) => void }) {
  const [value, setValue] = useState(saved);
  const submit = async () => {
    try {
      onDefaults(await api.saveTransferDefaults(value));
      onToast('Transfer defaults saved');
    } catch (e) {
      onToast((e as Error).message);
    }
  };
  return (
    <Section title="Transfer defaults" text="Every new transfer starts with these. You can still change them for a single transfer.">
      <TransferOptionsPanel value={value} onChange={setValue} canMove={false} />
      <button className={save} onClick={() => void submit()}>
        Save defaults
      </button>
    </Section>
  );
}

function LimitsSection({ saved, onToast }: SectionProps & { saved: NonNullable<Settings['limits']> }) {
  const [files, setFiles] = useState(String(saved.maxFiles));
  const [cap, setCap] = useState(String(saved.dailyCapGb));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const l = await api.saveLimits(Number(files), Number(cap));
      setFiles(String(l.maxFiles));
      setCap(String(l.dailyCapGb));
      onToast('Limits saved');
    } catch (err) {
      onToast((err as Error).message);
    }
  };
  return (
    <Section title="Speed and limits" text="These apply to all transfers on this server and work at once.">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Labelled label="Files at the same time" hint={`1 to ${saved.maxFilesAllowed}`}>
            <input
              className={input}
              type="number"
              required
              min={1}
              max={saved.maxFilesAllowed}
              value={files}
              onChange={(e) => setFiles(e.target.value)}
            />
          </Labelled>
          <Labelled
            label="Daily upload limit per Drive (GB)"
            hint="Google stops uploads at 750 GB a day. Transfers pause at your limit and go on by themselves."
          >
            <input className={input} type="number" required min={1} max={750} step="any" value={cap} onChange={(e) => setCap(e.target.value)} />
          </Labelled>
        </div>
        <button className={save}>Save limits</button>
      </form>
    </Section>
  );
}

function ServersSection({ onToast }: SectionProps) {
  const [list, setList] = useState<ServerList | null>(null);
  useEffect(() => {
    api.listServers().then(setList).catch(() => {});
  }, []);
  const others = list?.servers.filter((s) => s.kind !== list.current) ?? [];
  if (others.length === 0) return null;

  const submit = async (e: FormEvent<HTMLFormElement>, kind: string) => {
    e.preventDefault();
    try {
      setList(await api.saveServer(kind, String(new FormData(e.currentTarget).get('url'))));
      onToast('Server address saved');
    } catch (err) {
      onToast((err as Error).message);
    }
  };
  return (
    <Section title="Other servers" text="Addresses of your other Cloud Copy servers, for the Run transfers on menu.">
      {others.map((s) => (
        <form key={s.kind} onSubmit={(e) => void submit(e, s.kind)} className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-60">
            <Labelled label={s.label}>
              <input className={input} name="url" type="url" required placeholder="https://" defaultValue={s.url ?? ''} />
            </Labelled>
          </div>
          <button className={save}>Save address</button>
        </form>
      ))}
    </Section>
  );
}
