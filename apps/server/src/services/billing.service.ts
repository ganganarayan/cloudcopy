import { createHash, createPrivateKey, createSign } from 'node:crypto';
import { request } from 'node:https';
import { eq } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { openSecret, sealSecret } from '../security/crypto.js';
import type { SplitRoute } from '../engine/route-bands.js';
import { accessToken, parseServiceKey, type ServiceKey } from './compute.js';
import { maskSecret } from './settings.service.js';

const KEY = 'billing.sources';
/** A bill is asked for at most this often. */
const FRESH_MS = 60 * 60_000;
/** After an error or before the first figures, it is asked again sooner. */
const RETRY_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;

/** Google's standard usage cost export, switched on for this billing account. */
export const DEFAULT_BQ_TABLE = 'project-dcaf774f-f5a7-454d-95f.billing_export.gcp_billing_export_v1_01E083_941C3B_A84660';
export const DEFAULT_GCP_PROJECT = 'project-dcaf774f-f5a7-454d-95f';
/** The services the transfer machine is billed under: the VM, its disk and its traffic. */
const GCP_SERVICES = ['Compute Engine', 'Networking'];

/** Workers Paid: what the plan includes each month and what more costs, in US dollars. */
const CF_INCLUDED_REQUESTS = 10_000_000;
const CF_INCLUDED_CPU_MS = 30_000_000;
const CF_PER_MILLION_REQUESTS = 0.3;
const CF_PER_MILLION_CPU_MS = 0.02;

/** What one route's provider bills this month so far. amount is null when it cannot be told, with note saying why. */
export interface RouteBill {
  amount: number | null;
  currency: string | null;
  /** The first day of the month counted, YYYY-MM-DD. */
  periodStart: string;
  /** When the provider's figures were read. */
  asOf: string | null;
  note: string | null;
}

interface SavedGoogle {
  table: string;
  project: string;
  /** A key of its own; without it the Google Cloud machine's key is used. */
  sealedKey?: string;
  keyEmail?: string;
  keyId?: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}
interface SavedOracle {
  tenancy: string;
  user: string;
  fingerprint: string;
  region: string;
  sealedKey: string;
  keyMask: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}
interface SavedCloudflare {
  accountId: string;
  sealedToken: string;
  tokenMask: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}
interface Saved {
  google?: SavedGoogle;
  oracle?: SavedOracle;
  cloudflare?: SavedCloudflare;
}

export interface BillingView {
  google: { table: string; project: string; keyEmail: string | null; keyMask: string | null; wakeKeyEmail: string | null };
  oracle: { tenancy: string; user: string; fingerprint: string; region: string; keyMask: string } | null;
  cloudflare: { accountId: string; tokenMask: string } | null;
}

/** The first day of this month in UTC, YYYY-MM-DD. */
function monthStartUtc(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/** Google's invoice month (YYYYMM) is counted in Pacific time. */
export function invoiceMonth(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}${get('month')}`;
}

/** The body of a PEM key, for a mask that tells keys apart (the header lines are the same in all). */
function pemBody(pem: string): string {
  return pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
}

/**
 * A pasted PEM key with its line breaks back: a password field drops them, and the key does
 * not read without. Oracle's own "OCI_API_KEY" line after the footer is left out.
 */
export function normalizePem(text: string): string {
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!m) return text.trim();
  const body = m[2]!.replace(/\s+/g, '');
  return `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END ${m[1]}-----\n`;
}

/** What Cloudflare's Workers Paid charges beyond the plan for this much use. */
export function workersOverage(requests: number, cpuMs: number): number {
  const req = Math.max(0, requests - CF_INCLUDED_REQUESTS) / 1e6;
  const cpu = Math.max(0, cpuMs - CF_INCLUDED_CPU_MS) / 1e6;
  return req * CF_PER_MILLION_REQUESTS + cpu * CF_PER_MILLION_CPU_MS;
}

/** The HTTP signature Oracle Cloud asks of each API request (version 1, rsa-sha256). */
export function ociSignature(input: {
  method: string;
  host: string;
  path: string;
  date: string;
  body: string;
  keyId: string;
  privateKey: string;
}): Record<string, string> {
  const sha = createHash('sha256').update(input.body).digest('base64');
  const length = String(Buffer.byteLength(input.body));
  const headers: [string, string][] = [
    ['(request-target)', `${input.method.toLowerCase()} ${input.path}`],
    ['date', input.date],
    ['host', input.host],
    ['x-content-sha256', sha],
    ['content-type', 'application/json'],
    ['content-length', length],
  ];
  const signingString = headers.map(([k, v]) => `${k}: ${v}`).join('\n');
  const signature = createSign('RSA-SHA256').update(signingString).sign(input.privateKey, 'base64');
  return {
    date: input.date,
    host: input.host,
    'x-content-sha256': sha,
    'content-type': 'application/json',
    'content-length': length,
    authorization: `Signature version="1",keyId="${input.keyId}",algorithm="rsa-sha256",headers="${headers.map(([k]) => k).join(' ')}",signature="${signature}"`,
  };
}

function httpsJson(host: string, path: string, method: string, headers: Record<string, string>, body: string): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ host, path, method, headers, timeout: TIMEOUT_MS }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = { message: text.slice(0, 200) };
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Oracle Cloud did not answer in time')));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * What each transfer route costs this month, read from the provider's own billing: Google's
 * BigQuery billing export, Oracle's Usage API and Cloudflare's subscriptions plus Workers use.
 * Each figure is kept for an hour; the cards get what is known and a fresh read starts behind.
 */
export class BillingService {
  private readonly secretKey: Buffer;
  private readonly cache = new Map<SplitRoute, { bill: RouteBill; at: number; ttl: number }>();
  private readonly reading = new Map<SplitRoute, Promise<RouteBill>>();

  constructor(
    config: AppConfig,
    private readonly db: Db,
    /** The Google Cloud machine's service account key, when one is saved for waking it. */
    private readonly wakeKey: () => Promise<ServiceKey | null>,
  ) {
    this.secretKey = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  private async saved(): Promise<Saved> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY));
    return (row?.value as Saved | undefined) ?? {};
  }

  private async put(value: Saved, by: string): Promise<void> {
    const changed = { value, updatedAt: new Date(), updatedBy: by };
    await this.db.insert(settings).values({ key: KEY, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
  }

  private open(sealed: string): string {
    return openSecret(Buffer.from(sealed, 'base64'), this.secretKey).toString('utf8');
  }

  private seal(plain: string): string {
    return sealSecret(plain, this.secretKey).toString('base64');
  }

  /** For Settings. Keys and tokens never leave the server. */
  async view(): Promise<BillingView> {
    const s = await this.saved();
    const wake = await this.wakeKey().catch(() => null);
    return {
      google: {
        table: s.google?.table ?? DEFAULT_BQ_TABLE,
        project: s.google?.project ?? DEFAULT_GCP_PROJECT,
        keyEmail: s.google?.keyEmail ?? null,
        keyMask: s.google?.keyId ? maskSecret(s.google.keyId) : null,
        wakeKeyEmail: wake?.client_email ?? null,
      },
      oracle: s.oracle
        ? { tenancy: s.oracle.tenancy, user: s.oracle.user, fingerprint: s.oracle.fingerprint, region: s.oracle.region, keyMask: s.oracle.keyMask }
        : null,
      cloudflare: s.cloudflare ? { accountId: s.cloudflare.accountId, tokenMask: s.cloudflare.tokenMask } : null,
    };
  }

  /** Saves where Google's export is, and a key of its own if given (an empty key keeps the saved one; "wake" goes back to the machine's key). */
  async saveGoogle(input: { table: string; project: string; key?: string; useWakeKey?: boolean }, by: string): Promise<RouteBill> {
    const s = await this.saved();
    const google: SavedGoogle = { table: input.table, project: input.project };
    if (input.key) {
      const parsed = parseServiceKey(input.key);
      if (!parsed) throw new Error('That is not a service account key. Paste the whole JSON file from Google Cloud.');
      google.sealedKey = this.seal(JSON.stringify(parsed));
      google.keyEmail = parsed.client_email;
      google.keyId = parsed.private_key_id ?? parsed.client_email;
    } else if (!input.useWakeKey && s.google?.sealedKey) {
      google.sealedKey = s.google.sealedKey;
      google.keyEmail = s.google.keyEmail;
      google.keyId = s.google.keyId;
      if (s.google.off) google.off = true; // only a new key switches it on again
    }
    await this.put({ ...s, google }, by);
    return this.refresh('google');
  }

  async saveOracle(input: { tenancy: string; user: string; fingerprint: string; region: string; key?: string }, by: string): Promise<RouteBill> {
    const s = await this.saved();
    let sealedKey = s.oracle?.sealedKey;
    let keyMask = s.oracle?.keyMask;
    if (input.key) {
      input.key = normalizePem(input.key);
      try {
        createPrivateKey(input.key);
      } catch {
        throw new Error('That is not a private key. Paste the whole .pem file, from BEGIN to END, without a passphrase.');
      }
      sealedKey = this.seal(input.key);
      keyMask = maskSecret(pemBody(input.key));
    }
    if (!sealedKey || !keyMask) throw new Error('Paste the private key of the API key');
    await this.put({ ...s, oracle: { tenancy: input.tenancy, user: input.user, fingerprint: input.fingerprint, region: input.region, sealedKey, keyMask, ...(s.oracle?.off && !input.key ? { off: true } : {}) } }, by);
    return this.refresh('oracle');
  }

  async saveCloudflare(input: { accountId: string; token?: string }, by: string): Promise<RouteBill> {
    const s = await this.saved();
    const sealedToken = input.token ? this.seal(input.token) : s.cloudflare?.sealedToken;
    const tokenMask = input.token ? maskSecret(input.token) : s.cloudflare?.tokenMask;
    if (!sealedToken || !tokenMask) throw new Error('Paste the API token');
    await this.put({ ...s, cloudflare: { accountId: input.accountId, sealedToken, tokenMask, ...(s.cloudflare?.off && !input.token ? { off: true } : {}) } }, by);
    return this.refresh('cloudflare');
  }

  /**
   * What is known of each route's bill, at once. A missing or old figure is read again behind,
   * so the next look has it.
   */
  peek(routes: readonly SplitRoute[]): Partial<Record<SplitRoute, RouteBill>> {
    const out: Partial<Record<SplitRoute, RouteBill>> = {};
    for (const route of routes) {
      const c = this.cache.get(route);
      if (!c || Date.now() - c.at > c.ttl) void this.refresh(route).catch(() => {});
      out[route] = c?.bill ?? { amount: null, currency: null, periodStart: monthStartUtc(new Date()), asOf: null, note: 'Reading the bill' };
    }
    return out;
  }

  /** Reads one route's bill now (once at a time) and keeps it. */
  refresh(route: SplitRoute): Promise<RouteBill> {
    const running = this.reading.get(route);
    if (running) return running;
    const p = this.read(route)
      .then((bill) => {
        this.cache.set(route, { bill, at: Date.now(), ttl: bill.amount === null ? RETRY_MS : FRESH_MS });
        return bill;
      })
      .finally(() => this.reading.delete(route));
    this.reading.set(route, p);
    return p;
  }

  private async read(route: SplitRoute): Promise<RouteBill> {
    const now = new Date();
    const base = { periodStart: monthStartUtc(now) };
    const none = (note: string): RouteBill => ({ ...base, amount: null, currency: null, asOf: null, note });
    try {
      const s = await this.saved();
      if (s[route]?.off) return none('The key is disabled in Settings');
      if (route === 'google') return { ...base, ...(await this.readGoogle(s.google, now)) };
      if (route === 'oracle') return s.oracle ? { ...base, ...(await this.readOracle(s.oracle, now)) } : none('No Oracle API key in Settings');
      return s.cloudflare ? { ...base, ...(await this.readCloudflare(s.cloudflare, now)) } : none('No Cloudflare token in Settings');
    } catch (err) {
      return none((err as Error).message.slice(0, 160));
    }
  }

  private async readGoogle(g: SavedGoogle | undefined, now: Date): Promise<Omit<RouteBill, 'periodStart'>> {
    const key = g?.sealedKey ? (JSON.parse(this.open(g.sealedKey)) as ServiceKey) : await this.wakeKey();
    if (!key) return { amount: null, currency: null, asOf: null, note: 'No Google Cloud key in Settings' };
    const table = g?.table ?? DEFAULT_BQ_TABLE;
    const project = g?.project ?? DEFAULT_GCP_PROJECT;
    if (!/^[\w.-]+$/.test(table) || table.split('.').length !== 3) throw new Error('The BigQuery table must be project.dataset.table');
    const jobProject = table.split('.')[0]!;
    const token = await accessToken(key, 'https://www.googleapis.com/auth/bigquery');
    const query = `SELECT SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS total,
        ANY_VALUE(currency) AS currency, MAX(export_time) AS asof, COUNT(*) AS n
      FROM \`${table}\`
      WHERE invoice.month = @month AND project.id = @project AND service.description IN UNNEST(@services)`;
    const res = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(jobProject)}/queries`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        useLegacySql: false,
        timeoutMs: TIMEOUT_MS,
        parameterMode: 'NAMED',
        queryParameters: [
          { name: 'month', parameterType: { type: 'STRING' }, parameterValue: { value: invoiceMonth(now) } },
          { name: 'project', parameterType: { type: 'STRING' }, parameterValue: { value: project } },
          {
            name: 'services',
            parameterType: { type: 'ARRAY', arrayType: { type: 'STRING' } },
            parameterValue: { arrayValues: GCP_SERVICES.map((value) => ({ value })) },
          },
        ],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS + 5000),
    });
    const j = (await res.json().catch(() => ({}))) as {
      jobComplete?: boolean;
      rows?: { f: { v: string | null }[] }[];
      error?: { message?: string; status?: string };
    };
    if (!res.ok) {
      if (res.status === 404) return { amount: null, currency: null, asOf: null, note: 'No billing data yet. Google can take up to a day for the first figures.' };
      if (res.status === 403) throw new Error(`Google refuses ${key.client_email} the billing export: give it BigQuery Data Viewer and Job User`);
      throw new Error(j.error?.message ?? `BigQuery answered ${res.status}`);
    }
    if (!j.jobComplete) return { amount: null, currency: null, asOf: null, note: 'BigQuery is still counting, look again shortly' };
    const [total, currency, asof, n] = j.rows?.[0]?.f.map((c) => c.v) ?? [];
    if (!n || n === '0') return { amount: null, currency: null, asOf: null, note: 'No billing data yet. Google can take up to a day for the first figures.' };
    // BigQuery gives a TIMESTAMP as seconds since 1970, as a string.
    const asOf = asof ? new Date(Number(asof) * 1000).toISOString() : now.toISOString();
    return { amount: Number(total ?? 0), currency: currency ?? null, asOf, note: null };
  }

  private async readOracle(o: SavedOracle, now: Date): Promise<Omit<RouteBill, 'periodStart'>> {
    const host = `usageapi.${o.region}.oci.oraclecloud.com`;
    const path = '/20200107/usage';
    const start = `${monthStartUtc(now)}T00:00:00.000Z`;
    // Oracle takes whole days only: up to the start of tomorrow.
    const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const body = JSON.stringify({ tenantId: o.tenancy, timeUsageStarted: start, timeUsageEnded: tomorrow.toISOString(), granularity: 'MONTHLY', queryType: 'COST' });
    const headers = ociSignature({
      method: 'POST',
      host,
      path,
      date: now.toUTCString(),
      body,
      keyId: `${o.tenancy}/${o.user}/${o.fingerprint}`,
      privateKey: this.open(o.sealedKey),
    });
    const { status, json } = await httpsJson(host, path, 'POST', headers, body);
    const j = json as { items?: { computedAmount?: number | null; currency?: string | null }[]; message?: string; code?: string };
    if (status === 401) throw new Error('Oracle Cloud does not accept this API key. Check the OCIDs, fingerprint and key.');
    if (status === 404 && j.code === 'NotAuthorizedOrNotFound') throw new Error('Oracle Cloud refuses this user the usage figures');
    if (status < 200 || status >= 300) throw new Error(j.message ?? `Oracle Cloud answered ${status}`);
    const items = j.items ?? [];
    const amount = items.reduce((sum, i) => sum + (i.computedAmount ?? 0), 0);
    // Oracle leaves the currency blank on a tenancy that has only used Always Free.
    const currency = items.map((i) => (i.currency ?? '').trim()).find(Boolean) ?? null;
    const nothing = amount === 0 && !currency;
    return { amount, currency, asOf: now.toISOString(), note: items.length === 0 || nothing ? 'Always Free: nothing billed' : null };
  }

  private async readCloudflare(c: SavedCloudflare, now: Date): Promise<Omit<RouteBill, 'periodStart'>> {
    const token = this.open(c.sealedToken);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const subsRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(c.accountId)}/subscriptions`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const subs = (await subsRes.json().catch(() => ({}))) as {
      success?: boolean;
      errors?: { message?: string }[];
      result?: { price?: number; currency?: string; frequency?: string; state?: string }[];
    };
    if (!subsRes.ok || !subs.success) throw new Error(`Cloudflare refuses the billing figures: ${subs.errors?.[0]?.message ?? subsRes.status}`);
    const perMonth: Record<string, number> = { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };
    const live = (subs.result ?? []).filter((s) => (s.state ?? '').toLowerCase() !== 'cancelled');
    const plan = live.reduce((sum, s) => sum + (s.price ?? 0) * (perMonth[(s.frequency ?? 'monthly').toLowerCase()] ?? 1), 0);
    const currency = live.find((s) => s.currency)?.currency ?? 'USD';
    // The free plans are listed too, at a price of 0.
    const paid = plan > 0;

    // Workers use this month, for what the plan does not include. Best effort: the plan alone stands without it.
    let overage = 0;
    let usageNote: string | null = null;
    try {
      const gql = await fetch('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: `query($a: string!, $s: Time!, $e: Time!) { viewer { accounts(filter: { accountTag: $a }) {
            workersInvocationsAdaptive(limit: 1, filter: { datetime_geq: $s, datetime_leq: $e }) { sum { requests } quantiles { cpuTimeP50 } } } } }`,
          variables: { a: c.accountId, s: `${monthStartUtc(now)}T00:00:00Z`, e: now.toISOString() },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const g = (await gql.json().catch(() => ({}))) as {
        data?: { viewer?: { accounts?: { workersInvocationsAdaptive?: { sum?: { requests?: number }; quantiles?: { cpuTimeP50?: number } }[] }[] } };
        errors?: { message?: string }[] | null;
      };
      if (g.errors?.length) throw new Error(g.errors[0]?.message ?? 'GraphQL error');
      const row = g.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive?.[0];
      const requests = row?.sum?.requests ?? 0;
      // cpuTimeP50 is in microseconds: the median request, times the requests, roughly.
      const cpuMs = ((row?.quantiles?.cpuTimeP50 ?? 0) * requests) / 1000;
      if (paid) overage = workersOverage(requests, cpuMs);
      if (overage > 0) usageNote = 'Plan plus Workers use beyond it, estimated';
    } catch {
      usageNote = 'Plan only: Workers use could not be read';
    }
    return {
      amount: plan + overage,
      currency,
      asOf: now.toISOString(),
      note: paid ? usageNote : 'Free plan: nothing billed',
    };
  }
}
