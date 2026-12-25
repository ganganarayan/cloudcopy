import { eq } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import type { AppConfig } from '../config.js';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { openSecret, sealSecret } from '../security/crypto.js';
import { maskSecret } from './settings.service.js';

const KEY = 'mail.smtp';
const SENDER = /^(?:[^<>\r\n]*<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

interface SavedMail {
  host: string;
  port: number;
  /** The login. Some services use a word here, so it says nothing about the sender. */
  user: string;
  /** AES-256-GCM sealed, base64. */
  pass: string;
  from: string;
  /** Disabled in Settings: kept, but not used. */
  off?: boolean;
}
export interface MailView {
  host: string;
  port: number;
  user: string;
  from: string;
  passMask: string | null;
}
export interface MailInput {
  host: string;
  port: number;
  user: string;
  from: string;
  /** Left out to keep the saved one. */
  pass?: string;
  testTo: string;
}
interface Message {
  to: string;
  subject: string;
  text: string;
}
export type SendMail = (smtp: { host: string; port: number; user: string; pass: string }, message: Message & { from: string }) => Promise<void>;

const overSmtp: SendMail = async (smtp, message) => {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    requireTLS: smtp.port !== 465,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
    socketTimeout: 20_000,
  });
  await transport.sendMail(message);
};

/** Email over the SMTP login saved in Settings. */
export class MailService {
  private readonly key: Buffer;

  constructor(
    config: AppConfig,
    private readonly db: Db,
    private readonly deliver: SendMail = overSmtp,
  ) {
    this.key = Buffer.from(config.CREDENTIALS_KEY, 'base64');
  }

  private async saved(): Promise<SavedMail | null> {
    const [row] = await this.db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY));
    return (row?.value as SavedMail | undefined) ?? null;
  }

  private open(saved: SavedMail): string | null {
    try {
      return openSecret(Buffer.from(saved.pass, 'base64'), this.key).toString('utf8');
    } catch {
      return null; // the encryption key was changed
    }
  }

  async view(): Promise<MailView | null> {
    const saved = await this.saved();
    if (!saved) return null;
    const { pass: _sealed, off: _off, ...rest } = saved;
    const pass = this.open(saved);
    return { ...rest, passMask: pass && maskSecret(pass) };
  }

  async configured(): Promise<boolean> {
    const saved = await this.saved();
    return saved !== null && !saved.off;
  }

  /** Sends a test email with the new details first, and saves them only when that works. */
  async save(input: MailInput, by: string): Promise<MailView | null> {
    const { testTo, pass: newPass, ...rest } = input;
    if (!SENDER.test(rest.from)) throw new Error('Enter a From address, for example Cloud Copy <support@yourdomain.com>');
    const old = await this.saved();
    const pass = newPass ?? (old && this.open(old));
    if (!pass) throw new Error('Enter the SMTP password or token');
    try {
      await this.deliver(
        { host: rest.host, port: rest.port, user: rest.user, pass },
        { from: rest.from, to: testTo, subject: 'Cloud Copy email is working', text: 'Cloud Copy can now email codes for a forgotten password.' },
      );
    } catch (err) {
      throw new Error(`Not saved, the test email could not be sent: ${(err as Error).message}`);
    }
    const value: SavedMail = { ...rest, pass: sealSecret(pass, this.key).toString('base64') };
    if (old?.off && !newPass) value.off = true; // only a new password switches it on again
    const changed = { value, updatedAt: new Date(), updatedBy: by };
    await this.db.insert(settings).values({ key: KEY, ...changed }).onConflictDoUpdate({ target: settings.key, set: changed });
    return this.view();
  }

  async remove(): Promise<void> {
    await this.db.delete(settings).where(eq(settings.key, KEY));
  }

  async send(message: Message): Promise<void> {
    const saved = await this.saved();
    if (!saved) throw new Error('email is not set up');
    if (saved.off) throw new Error('the SMTP password is disabled in Settings');
    const pass = this.open(saved);
    if (!pass) throw new Error('the saved SMTP password cannot be read, enter it again in Settings');
    await this.deliver({ host: saved.host, port: saved.port, user: saved.user, pass }, { ...message, from: saved.from });
  }
}
