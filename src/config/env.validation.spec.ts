import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.validation.js';

const validConfig = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
};

describe('validateEnv', () => {
  it('accepts the required variables and coerces PORT', () => {
    expect(validateEnv(validConfig)).toEqual({
      NODE_ENV: 'test',
      PORT: 3000,
      DATABASE_URL: validConfig.DATABASE_URL,
    });
  });

  it('rejects a missing DATABASE_URL without echoing other values', () => {
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        PORT: '3000',
      }),
    ).toThrow('DATABASE_URL must be a PostgreSQL connection URL');
  });

  it('rejects an invalid database URL without including the value', () => {
    const secretUrl = 'mysql://app:super-secret@db.internal:3306/pacificvido';

    expect.assertions(2);
    try {
      validateEnv({
        NODE_ENV: 'production',
        PORT: '3000',
        DATABASE_URL: secretUrl,
      });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : '';
      expect(message).not.toContain('super-secret');
    }
  });
});
