import { describe, expect, it } from 'vitest';
import { assertWorkerId, createWorkerId } from './worker-identity.js';

describe('worker identity', () => {
  it('creates a fresh id with no credentials', () => {
    const first = createWorkerId();
    const second = createWorkerId();
    expect(first).not.toBe(second);
    expect(first.startsWith('w')).toBe(true);
    expect(first).not.toContain(':');
    expect(first).not.toContain('/');
    expect(first).not.toContain('@');
    expect(() => assertWorkerId(first)).not.toThrow();
    expect(() => assertWorkerId('postgres://user:secret@db/prod')).toThrow(
      /WORKER_ID_INVALID/,
    );
  });
});
