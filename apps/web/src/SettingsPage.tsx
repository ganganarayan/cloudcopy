import { useCallback, useContext, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { api, formatIST, formatMoney, type BillingSettings, type RouteBill, type GoogleCheck, type McpStatus, type Settings, type TransferOptions, type WakeSettings, type CloudflareSettings, type SplitBands,
  type MailSettings,
  type Traffic,
} from './api.js';
import { KeyRow, SavedKeysContext } from './KeyRow.js';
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
  /** Counts key changes: the forms start again from what is saved now. */
  const [round, setRound] = useState(0);

  useEffect(() => {
    api.settings().then(setSettings, (e: Error) => setError(e.message));
  }, []);
  const onChanged = useCallback(async () => {
    setSettings(await api.settings());
    setRound((n) => n + 1);
  }, []);
  const refresh = useCallback(() => void api.settings().then((now) => setSettings((s) => s && { ...s, keys: now.keys }), () => {}), []);
  const keys = settings?.keys;
  const savedKeys = useMemo(() => ({ keys: keys ?? [], onChanged, refresh, onToast }), [keys, onChanged, refresh, onToast]);

  if (error) {
    return (
      <p role="alert" className="text-red-400">
        {error}
      </p>
    );
  }
  if (!settings) return <p className="text-slate-400">Loading settings…</p>;
  return (
    <SavedKeysContext.Provider value={savedKeys}>
      <div className="max-w-3xl space-y-8" key={round}>
        <h2 className="text-xl font-semibold">Settings</h2>
        {settings.google && <GoogleSection saved={settings.google} onToast={onToast} />}
        <DefaultsSection saved={settings.transferDefaults} onToast={onToast} onDefaults={onDefaults} />
        <McpSection onToast={onToast} />
        <PasswordSection email={email} onToast={onToast} />
        {settings.canSetMail && <MailSection saved={settings.mail} email={email} onToast={onToast} />}
        {settings.wake && <WakeSection saved={settings.wake.google} onToast={onToast} />}
        {settings.wake && <CloudflareSection saved={settings.cloudflare} onToast={onToast} />}
        {settings.billing && <BillingSection saved={settings.billing} onToast={onToast} />}
        {settings.traffic && <TrafficSection saved={settings.traffic} onToast={onToast} />}
        {settings.wake && <BandsSection saved={settings.bands} onToast={onToast} />}
        {settings.limits && <LimitsSection saved={settings.limits} onToast={onToast} />}
      </div>
    </SavedKeysContext.Provider>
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
  const { refresh } = useContext(SavedKeysContext);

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
      refresh();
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
          hint={google.secretMask ? 'Leave the field empty to keep the saved one.' : 'No secret in use yet.'}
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
        <KeyRow id="google" />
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

const MACHINE_STATE: Record<string, string> = {
  RUNNING: 'it is on right now',
  TERMINATED: 'it is asleep right now',
  STOPPING: 'it is going to sleep right now',
  STAGING: 'it is starting right now',
  PROVISIONING: 'it is starting right now',
  SUSPENDED: 'it is suspended right now',
};

function WakeSection({ saved, onToast }: SectionProps & { saved: WakeSettings | null }) {
  const [wake, setWake] = useState(saved);
  const [project, setProject] = useState(saved?.project ?? '');
  const [zone, setZone] = useState(saved?.zone ?? '');
  const [instance, setInstance] = useState(saved?.instance ?? '');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const { refresh } = useContext(SavedKeysContext);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      const r = await api.saveWake({ project: project.trim(), zone: zone.trim(), instance: instance.trim(), key: key.trim() || undefined });
      setWake(r.wake);
      setProject(r.wake.project);
      setKey('');
      setStatus(r.status);
      refresh();
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Google Cloud machine: sleep and wake"
      text="The Google Cloud transfer server turns itself off 5 minutes after its last transfer, so it costs nothing while idle. With this key the app turns it on again when you start a transfer on it."
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="grid sm:grid-cols-3 gap-3">
          <Labelled label="Project ID" hint="Empty: the project of the key.">
            <input className={input} autoComplete="off" value={project} onChange={(e) => setProject(e.target.value)} />
          </Labelled>
          <Labelled label="Zone">
            <input className={input} required autoComplete="off" placeholder="us-central1-a" value={zone} onChange={(e) => setZone(e.target.value)} />
          </Labelled>
          <Labelled label="Machine name">
            <input className={input} required autoComplete="off" value={instance} onChange={(e) => setInstance(e.target.value)} />
          </Labelled>
        </div>
        <Labelled
          label="Service account key (JSON)"
          hint={
            wake ? (
              `The saved one is of ${wake.email}. Leave the field empty to keep it.`
            ) : (
              'Make a service account with the role Compute Instance Admin, add a JSON key to it, and paste the whole file here.'
            )
          }
        >
          <PasswordInput
            className={input}
            name="wake-key"
            autoComplete="off"
            required={!wake}
            placeholder={wake ? 'Paste a new key to replace it' : 'Paste the JSON key file'}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </Labelled>
        <KeyRow id="wake" />
        <button className={save} disabled={busy}>
          {busy ? 'Checking with Google…' : 'Save and check'}
        </button>
        {status && (
          <p role="status" className="text-sm text-emerald-400">
            Saved. Google accepts the key and finds the machine: {MACHINE_STATE[status] ?? status.toLowerCase()}.
          </p>
        )}
      </form>
    </Section>
  );
}

function CloudflareSection({ saved, onToast }: SectionProps & { saved: CloudflareSettings | null }) {
  const [cf, setCf] = useState(saved);
  const [url, setUrl] = useState(saved?.url ?? '');
  const [secret, setSecret] = useState('');
  const [plan, setPlan] = useState<'free' | 'paid'>(saved?.plan ?? 'free');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const { refresh } = useContext(SavedKeysContext);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      const r = await api.saveCloudflare({ url: url.trim(), secret: secret.trim() || undefined, plan });
      setCf(r.cloudflare);
      setUrl(r.cloudflare.url);
      setPlan(r.cloudflare.plan);
      setSecret('');
      setStatus(r.status);
      refresh();
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Cloudflare route"
      text="A Cloudflare Worker that carries MEGA to Google Drive transfers, with no machine of your own. Choose Cloudflare under Run transfers on. Drive to MEGA still runs on Hostinger, Google Cloud or Oracle Cloud."
    >
      <form onSubmit={submit} className="space-y-4">
        <Labelled label="Worker address" hint="As Cloudflare shows it after deploying, for example https://cloudcopy-transfer.NAME.workers.dev">
          <input className={input} type="url" required autoComplete="off" value={url} onChange={(e) => setUrl(e.target.value)} />
        </Labelled>
        <Labelled
          label="Secret"
          hint={
            cf ? (
              'Leave the field empty to keep the saved one.'
            ) : (
              'The TRANSFER_SECRET set on the Worker.'
            )
          }
        >
          <PasswordInput
            className={input}
            name="cloudflare-secret"
            autoComplete="off"
            required={!cf}
            placeholder={cf ? 'Enter a new secret to replace it' : ''}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        </Labelled>
        <KeyRow id="cloudflare" />
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-slate-200">Cloudflare plan</legend>
          <label className="flex items-start gap-2 text-sm text-slate-300">
            <input type="radio" name="cloudflare-plan" className="mt-1" checked={plan === 'free'} onChange={() => setPlan('free')} />
            <span>
              Free: pieces of 4 MB, because the free plan gives the Worker very little processor time. Files up to 1 MB are
              confirmed by checksum; larger ones by their size only, and a move keeps their original.
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm text-slate-300">
            <input type="radio" name="cloudflare-plan" className="mt-1" checked={plan === 'paid'} onChange={() => setPlan('paid')} />
            <span>Workers Paid: pieces of 64 MB, faster, with every file's checksum confirmed.</span>
          </label>
        </fieldset>
        <button className={save} disabled={busy}>
          {busy ? 'Checking the Worker…' : 'Save and check'}
        </button>
        {status && (
          <p role="status" className="text-sm text-emerald-400">
            Saved. {status}.
          </p>
        )}
      </form>
    </Section>
  );
}

/** What a save read back: the bill as it stands, or why there is none yet. */
function billStatus(bill: RouteBill): { text: string; color: string } {
  if (bill.amount !== null) {
    return { text: `Saved. This month so far: ${formatMoney(bill.amount, bill.currency)}${bill.note ? ` (${bill.note})` : ''}.`, color: 'text-emerald-400' };
  }
  return { text: `Saved. ${bill.note ?? 'No figures yet'}.`, color: 'text-amber-400' };
}

function Status({ status }: { status: { text: string; color: string } | null }) {
  return status ? (
    <p role="status" className={`text-sm ${status.color}`}>
      {status.text}
    </p>
  ) : null;
}

function SavedHint({ mask, empty }: { mask: string | null | undefined; empty: string }) {
  return mask ? (
    <>Leave the field empty to keep the saved one.</>
  ) : (
    <>{empty}</>
  );
}

/**
 * Where each route's monthly bill is read, for the "This month" line on the route cards: Google's
 * BigQuery billing export, an Oracle Cloud API key and a Cloudflare API token.
 */
function BillingSection({ saved, onToast }: SectionProps & { saved: BillingSettings }) {
  const [billing, setBilling] = useState(saved);
  return (
    <Section
      title="Billing"
      text="What each route costs this month, read from the provider's own billing and shown on the route cards of a transfer split by size. Figures are read again about once an hour."
    >
      <GoogleBilling billing={billing} onSaved={setBilling} onToast={onToast} />
      <OracleBilling billing={billing} onSaved={setBilling} onToast={onToast} />
      <CloudflareBilling billing={billing} onSaved={setBilling} onToast={onToast} />
    </Section>
  );
}

type BillingFormProps = SectionProps & { billing: BillingSettings; onSaved: (b: BillingSettings) => void };

function useBillingSave(onSaved: (b: BillingSettings) => void, onToast: (m: string) => void) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; color: string } | null>(null);
  const { refresh } = useContext(SavedKeysContext);
  const run = async (save: () => Promise<{ billing: BillingSettings; bill: RouteBill }>, after: () => void) => {
    setBusy(true);
    setStatus(null);
    try {
      const r = await save();
      onSaved(r.billing);
      after();
      setStatus(billStatus(r.bill));
      refresh();
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, status, run };
}

function GoogleBilling({ billing, onSaved, onToast }: BillingFormProps) {
  const g = billing.google;
  const [table, setTable] = useState(g.table);
  const [project, setProject] = useState(g.project);
  const [key, setKey] = useState('');
  const { busy, status, run } = useBillingSave(onSaved, onToast);
  const submit = (e: FormEvent, useWakeKey = false) => {
    e.preventDefault();
    void run(
      () => api.saveBillingGoogle({ table: table.trim(), project: project.trim(), key: key.trim() || undefined, useWakeKey }),
      () => setKey(''),
    );
  };
  const using = g.keyEmail ?? g.wakeKeyEmail;
  return (
    <form onSubmit={submit} className="space-y-3 border-t border-slate-800 pt-4">
      <h4 className="font-medium text-slate-200">Google Cloud</h4>
      <Labelled label="BigQuery billing table" hint="project.dataset.table of the standard usage cost export">
        <input className={input} required autoComplete="off" value={table} onChange={(e) => setTable(e.target.value)} />
      </Labelled>
      <Labelled label="Project of the transfer machine" hint="Only its Compute Engine and Networking costs are counted.">
        <input className={input} required autoComplete="off" value={project} onChange={(e) => setProject(e.target.value)} />
      </Labelled>
      <Labelled
        label="Service account key (optional)"
        hint={
          g.keyEmail ? (
            <SavedHint mask={g.keyMask} empty="" />
          ) : using ? (
            `Empty: the Google Cloud machine's key is used (${using}). It needs BigQuery Data Viewer and BigQuery Job User.`
          ) : (
            'Paste a key with BigQuery Data Viewer and BigQuery Job User, or save the Google Cloud machine key above.'
          )
        }
      >
        <PasswordInput
          className={input}
          name="billing-google-key"
          autoComplete="off"
          placeholder={g.keyEmail ? 'Paste a new key to replace it' : 'The whole JSON key file'}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </Labelled>
      <KeyRow id="billing-google" />
      <div className="flex flex-wrap gap-3">
        <button className={save} disabled={busy}>
          {busy ? 'Reading the bill…' : 'Save and read'}
        </button>
        {g.keyEmail && g.wakeKeyEmail && (
          <button type="button" className="px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600" disabled={busy} onClick={(e) => submit(e, true)}>
            Use the machine's key instead
          </button>
        )}
      </div>
      <Status status={status} />
    </form>
  );
}

function OracleBilling({ billing, onSaved, onToast }: BillingFormProps) {
  const o = billing.oracle;
  const [tenancy, setTenancy] = useState(o?.tenancy ?? '');
  const [user, setUser] = useState(o?.user ?? '');
  const [fingerprint, setFingerprint] = useState(o?.fingerprint ?? '');
  const [region, setRegion] = useState(o?.region ?? '');
  const [key, setKey] = useState('');
  const { busy, status, run } = useBillingSave(onSaved, onToast);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        api.saveBillingOracle({
          tenancy: tenancy.trim(),
          user: user.trim(),
          fingerprint: fingerprint.trim(),
          region: region.trim(),
          key: key.trim() || undefined,
        }),
      () => setKey(''),
    );
  };
  return (
    <form onSubmit={submit} className="space-y-3 border-t border-slate-800 pt-4">
      <h4 className="font-medium text-slate-200">Oracle Cloud</h4>
      <p className="text-sm text-slate-400">
        From Profile, API keys, Add API key: Oracle shows these values in the configuration file preview after the key is added.
      </p>
      <Labelled label="Tenancy OCID">
        <input className={input} required autoComplete="off" placeholder="ocid1.tenancy.oc1.." value={tenancy} onChange={(e) => setTenancy(e.target.value)} />
      </Labelled>
      <Labelled label="User OCID">
        <input className={input} required autoComplete="off" placeholder="ocid1.user.oc1.." value={user} onChange={(e) => setUser(e.target.value)} />
      </Labelled>
      <Labelled label="Fingerprint">
        <input className={input} required autoComplete="off" value={fingerprint} onChange={(e) => setFingerprint(e.target.value)} />
      </Labelled>
      <Labelled label="Home region" hint="For example ap-mumbai-1">
        <input className={input} required autoComplete="off" value={region} onChange={(e) => setRegion(e.target.value)} />
      </Labelled>
      <Labelled label="Private key" hint={<SavedHint mask={o?.keyMask} empty="The whole .pem file you downloaded, from BEGIN to END." />}>
        <PasswordInput
          className={input}
          name="billing-oracle-key"
          autoComplete="off"
          required={!o}
          placeholder={o ? 'Paste a new key to replace it' : ''}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
      </Labelled>
      <KeyRow id="billing-oracle" />
      <button className={save} disabled={busy}>
        {busy ? 'Reading the bill…' : 'Save and read'}
      </button>
      <Status status={status} />
    </form>
  );
}

function CloudflareBilling({ billing, onSaved, onToast }: BillingFormProps) {
  const c = billing.cloudflare;
  const [accountId, setAccountId] = useState(c?.accountId ?? '');
  const [token, setToken] = useState('');
  const { busy, status, run } = useBillingSave(onSaved, onToast);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api.saveBillingCloudflare({ accountId: accountId.trim(), token: token.trim() || undefined }), () => setToken(''));
  };
  return (
    <form onSubmit={submit} className="space-y-3 border-t border-slate-800 pt-4">
      <h4 className="font-medium text-slate-200">Cloudflare</h4>
      <Labelled label="Account ID" hint="Of the account that runs the Worker: 32 letters and digits, on the Workers overview.">
        <input className={input} required autoComplete="off" value={accountId} onChange={(e) => setAccountId(e.target.value)} />
      </Labelled>
      <Labelled
        label="API token"
        hint={<SavedHint mask={c?.tokenMask} empty="A token with Account Analytics: Read and Billing: Read on that account." />}
      >
        <PasswordInput
          className={input}
          name="billing-cloudflare-token"
          autoComplete="off"
          required={!c}
          placeholder={c ? 'Paste a new token to replace it' : ''}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </Labelled>
      <KeyRow id="billing-cloudflare" />
      <button className={save} disabled={busy}>
        {busy ? 'Reading the bill…' : 'Save and read'}
      </button>
      <Status status={status} />
    </form>
  );
}

/** How much of the Hostinger server's monthly traffic its transfer route may use. */
function TrafficSection({ saved, onToast }: SectionProps & { saved: Traffic }) {
  const [traffic, setTraffic] = useState(saved);
  const [limit, setLimit] = useState(String(saved.limitGb));
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.saveTraffic(Number(limit));
      setTraffic(r.traffic);
      setLimit(String(r.traffic.limitGb));
      onToast('Monthly limit saved.');
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [year, month] = traffic.month.split('-');
  return (
    <Section
      title="Hostinger route: monthly traffic"
      text="The live apps run on the same server, and Hostinger slows the whole server down once its traffic for the month is used up. At this limit the Hostinger route takes no new files and its transfers go on at Google Cloud. Downloads and uploads both count, so a copied file counts twice."
    >
      <p className="text-sm" role="status">
        <span aria-hidden="true">{traffic.reached ? '🟡' : '🟢'}</span> Used in {month}-{year}: {traffic.usedGb.toLocaleString('en-IN', { maximumFractionDigits: 1 })} GB of{' '}
        {traffic.limitGb.toLocaleString('en-IN')} GB
      </p>
      <form onSubmit={submit} className="space-y-4">
        <Labelled label="Monthly limit (GB)" hint="Up to 7,000. The plan includes 8,000 GB for everything on the server.">
          <input className={input} type="number" required min={1} max={7000} step="any" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Labelled>
        <button className={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save monthly limit'}
        </button>
      </form>
    </Section>
  );
}

/** Where "Google, Oracle and Cloudflare, by file size" divides a transfer between the three routes. */
function BandsSection({ saved, onToast }: SectionProps & { saved: SplitBands }) {
  const [small, setSmall] = useState(String(saved.smallMb));
  const [big, setBig] = useState(String(saved.bigMb));
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { bands } = await api.saveBands({ smallMb: Number(small), bigMb: Number(big) });
      setSmall(String(bands.smallMb));
      setBig(String(bands.bigMb));
      onToast('Size limits saved. Transfers use them at once.');
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title="Google, Oracle and Cloudflare, by file size"
      text="With this choice under Run transfers on, one transfer is carried by these three at once: small files through Cloudflare, medium ones on Oracle Cloud, big ones on Google Cloud. A route with nothing left in its own sizes takes the nearest sizes still waiting. Cloudflare only carries MEGA to Google Drive; for other pairs Google and Oracle share the files, split at the big-file limit."
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Labelled label="Small files: up to (MB)" hint="These go through Cloudflare.">
            <input className={input} type="number" required min={1} step="any" value={small} onChange={(e) => setSmall(e.target.value)} />
          </Labelled>
          <Labelled label="Big files: over (MB)" hint="These go on Google Cloud. Sizes in between go on Oracle Cloud.">
            <input className={input} type="number" required min={1} step="any" value={big} onChange={(e) => setBig(e.target.value)} />
          </Labelled>
        </div>
        <button className={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save size limits'}
        </button>
      </form>
    </Section>
  );
}

function MailSection({ saved, email, onToast }: SectionProps & { saved: MailSettings | null; email: string }) {
  const [mail, setMail] = useState(saved);
  const [host, setHost] = useState(saved?.host ?? 'smtp.zeptomail.in');
  const [port, setPort] = useState(String(saved?.port ?? 465));
  const [user, setUser] = useState(saved?.user ?? '');
  const [pass, setPass] = useState('');
  const [from, setFrom] = useState(saved?.from ?? '');
  const [testTo, setTestTo] = useState(email);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { refresh } = useContext(SavedKeysContext);
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await api.saveMail({ host, port: Number(port), user, from, pass: pass || undefined, testTo });
      setMail(r.mail);
      setPass('');
      refresh();
      onToast(`Email saved. A test email was sent to ${testTo}.`);
    });
  };
  return (
    <Section
      title="Email (SMTP)"
      text="Sends the one-time code when someone forgets their password. The same SMTP login works in all your apps; only the From address changes."
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Labelled label="SMTP host">
            <input className={input} required value={host} onChange={(e) => setHost(e.target.value)} />
          </Labelled>
          <Labelled label="Port" hint="465 or 587">
            <input className={input} type="number" required min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
          </Labelled>
          <Labelled label="Username" hint="As your mail service gives it: emailapikey for ZeptoMail, the full address for a mailbox.">
            <input className={input} required autoComplete="off" value={user} onChange={(e) => setUser(e.target.value)} />
          </Labelled>
          <Labelled label="Password or token" hint={mail?.passMask ? 'Leave empty to keep the saved one.' : undefined}>
            <PasswordInput
              className="bg-slate-800 border border-slate-700 rounded px-3 py-2"
              autoComplete="new-password"
              required={!mail}
              value={pass}
              onChange={(e) => setPass(e.target.value)}
            />
          </Labelled>
          <Labelled label="From address" hint="Any address on a domain verified with the mail service.">
            <input className={input} required placeholder="Cloud Copy <support@yourdomain.com>" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Labelled>
          <Labelled label="Send the test email to">
            <input className={input} type="email" required value={testTo} onChange={(e) => setTestTo(e.target.value)} />
          </Labelled>
        </div>
        <KeyRow id="mail" />
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button className={save} disabled={busy}>
            {busy ? 'Sending a test…' : 'Test and save'}
          </button>
        </div>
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
            hint="Google stops all uploads into an account past 750 GB in 24 hours, also your own. Cloud Copy counts the last 24 hours and stays at most 740 GB, leaving room for yours. Transfers wait at your limit and go on by themselves."
          >
            <input className={input} type="number" required min={1} max={740} step="any" value={cap} onChange={(e) => setCap(e.target.value)} />
          </Labelled>
        </div>
        <button className={save}>Save limits</button>
      </form>
    </Section>
  );
}
