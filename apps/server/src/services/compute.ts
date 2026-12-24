import { createSign } from 'node:crypto';

/** What Google gives in a service account key file. Only these fields are used. */
export interface ServiceKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
}

/** A Google Cloud virtual machine. */
export interface Machine {
  project: string;
  zone: string;
  instance: string;
}

const TIMEOUT_MS = 15_000;
const b64 = (v: string) => Buffer.from(v).toString('base64url');

/** Reads a pasted key file. Returns null when it is not a service account key. */
export function parseServiceKey(text: string): ServiceKey | null {
  try {
    const k = JSON.parse(text) as Partial<ServiceKey> & { type?: string };
    if (k.type !== 'service_account' || typeof k.client_email !== 'string' || typeof k.private_key !== 'string') return null;
    return { client_email: k.client_email, private_key: k.private_key, private_key_id: k.private_key_id, project_id: k.project_id };
  } catch {
    return null;
  }
}

/** A short-lived access token for a Google API (Compute Engine by default), signed with the key itself. */
export async function accessToken(key: ServiceKey, scope = 'https://www.googleapis.com/auth/compute'): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64(
    JSON.stringify({
      iss: key.client_email,
      scope,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 600,
    }),
  );
  const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(key.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${signature}` }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!j.access_token) throw new Error(`Google did not accept the key (${j.error_description ?? j.error ?? res.status})`);
  return j.access_token;
}

async function compute(key: ServiceKey, m: Machine, method: 'GET' | 'POST', action = ''): Promise<{ status?: string }> {
  const token = await accessToken(key);
  const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(m.project)}/zones/${encodeURIComponent(m.zone)}/instances/${encodeURIComponent(m.instance)}${action}`;
  const res = await fetch(url, { method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const j = (await res.json().catch(() => ({}))) as { status?: string; error?: { message?: string } };
  if (!res.ok) throw new Error(j.error?.message ?? `Google Cloud answered ${res.status}`);
  return j;
}

/** RUNNING, TERMINATED (stopped), STOPPING, STAGING, PROVISIONING, SUSPENDED and so on. */
export async function machineStatus(key: ServiceKey, m: Machine): Promise<string> {
  return (await compute(key, m, 'GET')).status ?? 'UNKNOWN';
}

/**
 * Turns the machine on when it is off. Returns its state before: a machine that is still
 * stopping cannot be started yet, so the caller tries again a little later.
 */
export async function startMachine(key: ServiceKey, m: Machine): Promise<string> {
  const status = await machineStatus(key, m);
  if (status === 'TERMINATED') await compute(key, m, 'POST', '/start');
  else if (status === 'SUSPENDED') await compute(key, m, 'POST', '/resume');
  return status;
}
