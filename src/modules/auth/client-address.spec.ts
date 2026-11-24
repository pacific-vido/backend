import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { clientAddress } from './client-address.js';

describe('clientAddress', () => {
  it('uses the socket peer and ignores X-Forwarded-For', () => {
    expect(
      clientAddress({
        ip: '203.0.113.10',
        headers: { 'x-forwarded-for': '198.51.100.20' },
        socket: { remoteAddress: '198.51.100.20' },
      } as Request),
    ).toBe('203.0.113.10');

    expect(
      clientAddress({
        ip: '',
        headers: { 'x-forwarded-for': '198.51.100.20' },
        socket: { remoteAddress: '::ffff:203.0.113.8' },
      } as Request),
    ).toBe('203.0.113.8');

    expect(clientAddress({ headers: {}, socket: {} } as Request)).toBe(
      'unknown',
    );
  });
});
