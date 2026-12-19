import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import { createMetrics } from '../src/observability/metrics.js';
import { GDriveProvider } from '../src/providers/gdrive/gdrive.provider.js';
import { ProgressBus } from '../src/realtime/bus.js';
import { TransferEngine } from '../src/engine/engine.js';
import type { EventService } from '../src/services/event.service.js';
import type { LogService } from '../src/services/log.service.js';
import { ProviderAccountService } from '../src/services/provider-account.service.js';

const config = loadConfig({
  DATABASE_URL: 'postgres://localhost/none',
  CREDENTIALS_KEY: randomBytes(32).toString('base64'),
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
} as NodeJS.ProcessEnv);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('database asleep or restarting', () => {
  it('looking for work never rejects, and warns once per outage', async () => {
    let down = true;
    const db = { execute: () => (down ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve({ rows: [] })) };
    const warn = vi.fn();
    const engine = new TransferEngine(
      config, db as unknown as Db, { warn } as unknown as LogService, {} as EventService, new ProgressBus(), createMetrics(),
    ) as unknown as { running: boolean; pump(): Promise<void> };
    engine.running = true;
    await engine.pump();
    await engine.pump();
    expect(warn).toHaveBeenCalledTimes(1);
    down = false;
    await engine.pump();
    down = true;
    await engine.pump();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('Drive connection state', () => {
  const reachedGoogle = 'reached google';
  const service = () => new ProviderAccountService(config, {} as Db);
  const start = (userId: string) => new URL(service().startDriveConnect(userId)).searchParams.get('state')!;
  // A fresh service each time: what a restarted server would be.
  const finish = (userId: string, state: string) => {
    vi.spyOn(GDriveProvider.prototype, 'authenticate').mockRejectedValue(new Error(reachedGoogle));
    return service().finishDriveConnect(userId, state, 'code');
  };

  it('survives a server restart', async () => {
    await expect(finish('u1', start('u1'))).rejects.toThrow(reachedGoogle);
  });

  it('is refused for another user, when altered, and when old', async () => {
    const state = start('u1');
    const refused = 'Invalid or expired OAuth state';
    await expect(finish('u2', state)).rejects.toThrow(refused);
    await expect(finish('u2', state.replace('u1', 'u2'))).rejects.toThrow(refused);
    await expect(finish('u1', 'junk')).rejects.toThrow(refused);
    vi.useFakeTimers({ now: Date.now() + 16 * 60 * 1000 });
    await expect(finish('u1', state)).rejects.toThrow(refused);
  });
});
