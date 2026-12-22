import { describe, expect, it } from 'vitest';
import { QUEUE_POOL_MAX, queuePoolConfig } from './queue-pool.js';

describe('worker queue pool', () => {
  it('caps the worker pool and does not follow the host CPU count', () => {
    const config = queuePoolConfig('postgresql://worker:secret@127.0.0.1:5432/pacificvido_test');
    expect(config.max).toBe(QUEUE_POOL_MAX);
    expect(config.max).toBe(4);
    expect(config.connectionTimeoutMillis).toBe(5_000);
    expect(config.idleTimeoutMillis).toBe(10_000);
    expect(config.connectionString).toContain('pacificvido_test');
    expect(config.options).toBe('-c timezone=UTC');
    expect(config.onConnect).toBeTypeOf('function');
  });
});
