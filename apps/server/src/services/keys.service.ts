import { eq } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { openSecret } from '../security/crypto.js';
import { maskSecret } from './settings.service.js';

type Json = Record<string, unknown>;

interface KeySpec {
  label: string;
  /** The settings row, and where in it the key's object is. */
  row: string;
  part?: string;
  /** The sealed key's field in that object. */
  field: string;
  /** Fields that go when the key is deleted; without it, the whole row or part goes. */
  drop?: string[];
  read?: (plain: string) => string;
  mask?: (saved: Json) => string | undefined;
}

/** What the app opens is only the fields it uses; with its type back it can be pasted again. */
const keyFile = (plain: string) => JSON.stringify({ type: 'service_account', ...(JSON.parse(plain) as Json) });

const KEYS = {
  google: { label: 'Google client secret', row: 'google.oauth', field: 'secret' },
  mail: { label: 'SMTP password', row: 'mail.smtp', field: 'pass' },
  wake: {
    label: 'Service account key',
    row: 'server.wake:google',
    field: 'sealed',
    read: keyFile,
    mask: (s) => maskSecret(String(s.keyId ?? '')),
  },
  cloudflare: { label: 'Worker secret', row: 'transfer.cloudflare', field: 'sealed' },
  'billing-google': {
    label: 'Billing service account key',
    row: 'billing.sources',
    part: 'google',
    field: 'sealedKey',
    drop: ['sealedKey', 'keyEmail', 'keyId', 'off'],
    read: keyFile,
    mask: (s) => maskSecret(String(s.keyId ?? '')),
  },
  'billing-oracle': { label: 'Oracle private key', row: 'billing.sources', part: 'oracle', field: 'sealedKey', mask: (s) => s.keyMask as string },
  'billing-cloudflare': { label: 'Cloudflare API token', row: 'billing.sources', part: 'cloudflare', field: 'sealedToken' },
} satisfies Record<string, KeySpec>;

export type KeyId = keyof typeof KEYS;
export const KEY_IDS = Object.keys(KEYS) as [KeyId, ...KeyId[]];
export type KeyStep = 'reveal' | 'enable' | 'disable' | 'delete';

export interface KeyView {
  id: KeyId;
  label: string;
  mask: string;
  off: boolean;
}

/**
 * View, copy, enable or disable, and delete for every key saved in Settings. A disabled key
 * stays saved with off: true, and each service that uses it behaves as if it were not set.
 */
export class KeysService {
  private readonly secretKey: Buffer;

  constructor(
    config: AppConfig,
    private readonly db: Db,
  ) {
    this.secretKey = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  private async row(key: string): Promise<Json | null> {
    const [r] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
    return (r?.value as Json | undefined) ?? null;
  }

  private part(spec: KeySpec, row: Json | null): Json | null {
    const saved = spec.part ? (row?.[spec.part] as Json | undefined) : row;
    return saved?.[spec.field] ? saved : null;
  }

  private open(spec: KeySpec, saved: Json): string | null {
    try {
      const plain = openSecret(Buffer.from(String(saved[spec.field]), 'base64'), this.secretKey).toString('utf8');
      return spec.read ? spec.read(plain) : plain;
    } catch {
      return null; // the encryption key was changed
    }
  }

  /** The saved keys, never their values. */
  async list(): Promise<KeyView[]> {
    const out: KeyView[] = [];
    const rows = new Map<string, Json | null>();
    for (const id of KEY_IDS) {
      const spec: KeySpec = KEYS[id];
      if (!rows.has(spec.row)) rows.set(spec.row, await this.row(spec.row));
      const saved = this.part(spec, rows.get(spec.row) ?? null);
      if (!saved) continue;
      out.push({ id, label: spec.label, off: saved.off === true, mask: spec.mask?.(saved) ?? maskSecret(this.open(spec, saved) ?? '') });
    }
    return out;
  }

  /** Only reveal returns the key itself. Null when it is not saved (any more) or cannot be read. */
  async act(id: KeyId, step: KeyStep, by: string): Promise<{ value?: string } | null> {
    const spec: KeySpec = KEYS[id];
    const row = await this.row(spec.row);
    const saved = this.part(spec, row);
    if (!row || !saved) return null;
    if (step === 'reveal') {
      const value = this.open(spec, saved);
      return value === null ? null : { value };
    }
    let next: Json | null;
    if (step !== 'delete') {
      const { off: _off, ...rest } = saved;
      next = step === 'disable' ? { ...rest, off: true } : rest;
    } else if (spec.drop) {
      next = Object.fromEntries(Object.entries(saved).filter(([k]) => !spec.drop!.includes(k)));
    } else {
      // The client ID stays, and an empty secret also keeps one from the environment out.
      next = id === 'google' ? { clientId: saved.clientId, secret: '' } : null;
    }
    if (spec.part) {
      const { [spec.part]: _old, ...others } = row;
      next = next ? { ...others, [spec.part]: next } : others;
    }
    if (next) await this.db.update(settings).set({ value: next, updatedAt: new Date(), updatedBy: by }).where(eq(settings.key, spec.row));
    else await this.db.delete(settings).where(eq(settings.key, spec.row));
    return {};
  }
}
