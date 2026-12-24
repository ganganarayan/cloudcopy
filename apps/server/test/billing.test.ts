import { describe, expect, it } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { invoiceMonth, normalizePem, ociSignature, workersOverage } from '../src/services/billing.service.js';
import { routeCards } from '../src/services/route-view.js';

describe('billing', () => {
  it('counts Google invoice months in Pacific time', () => {
    expect(invoiceMonth(new Date('2026-12-24T10:00:00Z'))).toBe('202612');
    // 1 January 05:00 UTC is still 31 December in California.
    expect(invoiceMonth(new Date('2027-01-01T05:00:00Z'))).toBe('202612');
  });

  it('charges Workers use only beyond what the plan includes', () => {
    expect(workersOverage(5_000_000, 1_000_000)).toBe(0);
    expect(workersOverage(20_000_000, 30_000_000)).toBeCloseTo(3);
    expect(workersOverage(10_000_000, 80_000_000)).toBeCloseTo(1);
  });

  it('signs Oracle requests so the key verifies them', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const h = ociSignature({
      method: 'POST',
      host: 'usageapi.ap-mumbai-1.oci.oraclecloud.com',
      path: '/20200107/usage',
      date: 'Thu, 24 Dec 2026 10:00:00 GMT',
      body: '{"a":1}',
      keyId: 't/u/f',
      privateKey: pem,
    });
    expect(h['content-length']).toBe('7');
    const sig = /signature="([^"]+)"/.exec(h.authorization!)![1]!;
    const signed = [
      '(request-target): post /20200107/usage',
      `date: ${h.date}`,
      `host: ${h.host}`,
      `x-content-sha256: ${h['x-content-sha256']}`,
      'content-type: application/json',
      'content-length: 7',
    ].join('\n');
    expect(createVerify('RSA-SHA256').update(signed).verify(publicKey, sig, 'base64')).toBe(true);
    expect(h.authorization).toContain('keyId="t/u/f"');
  });

  it('reads a pasted key that lost its line breaks', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const flat = `${pem.replace(/\n/g, ' ')} OCI_API_KEY`;
    expect(normalizePem(flat)).toBe(pem);
  });

  it('puts each route its own bill, and none without', () => {
    const bill = { amount: 1.5, currency: 'USD', periodStart: '2026-12-01', asOf: '2026-12-24T10:00:00Z', note: null };
    const cards = routeCards({ jobState: 'running', cloudflareTakesPart: true, counts: [], live: {}, limitUntil: null, billing: { google: bill } });
    expect(cards.find((c) => c.route === 'google')!.billing).toEqual(bill);
    expect(cards.find((c) => c.route === 'oracle')!.billing).toBeNull();
    expect(routeCards({ jobState: 'running', cloudflareTakesPart: true, counts: [], live: {}, limitUntil: null }).every((c) => c.billing === null)).toBe(true);
  });
});
