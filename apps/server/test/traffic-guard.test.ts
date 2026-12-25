import { describe, expect, it } from 'vitest';
import { countBytes } from '../src/services/traffic-guard.service.js';

describe('monthly traffic of the Hostinger route', () => {
  it('adds what came in and went out, without the loopback', () => {
    const dev = [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0',
      '  eth0: 1000 2 0 0 0 0 0 0 500 2 0 0 0 0 0 0',
      '  eth1:20 2 0 0 0 0 0 0 3 2 0 0 0 0 0 0',
    ].join('\n');
    expect(countBytes(dev)).toBe(1523);
  });
});
