import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { CloudProvider } from '@cloudcopy/provider-sdk';
import type { AppConfig } from '../src/config.js';
import { ProviderRegistry, type AccountRow } from '../src/providers/registry.js';

afterEach(() => vi.useRealTimers());

it('keeps the old connection in use while a new one is opened, also when that fails', async () => {
  vi.useFakeTimers();
  const registry = new ProviderRegistry({ CREDENTIALS_KEY: randomBytes(32).toString('base64') } as AppConfig);
  const opened: { ok: (p: CloudProvider) => void; fail: (e: Error) => void }[] = [];
  (registry as unknown as { open: unknown }).open = () => new Promise((ok, fail) => opened.push({ ok, fail }));
  const account = { id: 'a', providerId: 'mega' } as AccountRow;
  const [one, two] = [{ id: '1' }, { id: '2' }] as unknown as CloudProvider[];

  const first = registry.connect(account);
  void registry.connect(account);
  expect(opened).toHaveLength(1);
  opened[0]!.ok(one!);
  expect(await first).toBe(one);

  vi.advanceTimersByTime(31 * 60_000);
  expect(await registry.connect(account)).toBe(one);
  expect(await registry.connect(account)).toBe(one);
  expect(opened).toHaveLength(2);
  opened[1]!.fail(new Error('MEGA is busy'));
  expect(await registry.connect(account)).toBe(one);

  vi.advanceTimersByTime(31 * 60_000);
  expect(await registry.connect(account)).toBe(one);
  opened[2]!.ok(two!);
  await Promise.resolve();
  expect(await registry.connect(account)).toBe(two);
});
