import { describe, expect, it } from 'vitest';
import { mailboxMatches, validateEnv } from './env.validation.js';

const TEST_JWT_SECRET = 'test-jwt-signing-key-9f3c2a7b1e8d4c6f';

const validConfig = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:password@127.0.0.1:5432/pacificvido_test',
  FRONTEND_URL: 'http://localhost:3001/',
  EMAIL_FROM: 'noreply@example.com',
  EMAIL_PROVIDER: 'log',
  JWT_SECRET: TEST_JWT_SECRET,
};

const gmailConfig = {
  ...validConfig,
  EMAIL_PROVIDER: 'gmail',
  EMAIL_FROM: 'Pacificvido <owner@gmail.com>',
  SMTP_HOST: 'smtp.gmail.com',
  SMTP_PORT: '465',
  SMTP_USER: 'owner@gmail.com',
  SMTP_PASSWORD: 'app-password-value',
};

describe('validateEnv', () => {
  it('accepts the required variables and coerces PORT', () => {
    expect(validateEnv(validConfig)).toEqual({
      NODE_ENV: 'test',
      PORT: 3000,
      DATABASE_URL: validConfig.DATABASE_URL,
      FRONTEND_URL: 'http://localhost:3001',
      EMAIL_FROM: 'noreply@example.com',
      EMAIL_PROVIDER: 'log',
      JWT_SECRET: TEST_JWT_SECRET,
    });
  });

  it('rejects the log email adapter in production', () => {
    expect(() =>
      validateEnv({
        ...validConfig,
        NODE_ENV: 'production',
        FRONTEND_URL: 'https://pacificvido.example',
        EMAIL_PROVIDER: 'log',
      }),
    ).toThrow('EMAIL_PROVIDER=log is not allowed in production');
  });

  it('rejects an unknown email provider instead of accepting a stub', () => {
    expect(() =>
      validateEnv({
        ...validConfig,
        EMAIL_PROVIDER: 'smtp',
      }),
    ).toThrow('EMAIL_PROVIDER is not supported');
  });

  it('rejects a non-https frontend URL in production', () => {
    expect(() =>
      validateEnv({
        ...validConfig,
        NODE_ENV: 'production',
        FRONTEND_URL: 'http://pacificvido.example',
        EMAIL_PROVIDER: 'log',
      }),
    ).toThrow('FRONTEND_URL must use https in production');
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
        ...validConfig,
        NODE_ENV: 'production',
        DATABASE_URL: secretUrl,
      });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : '';
      expect(message).not.toContain('super-secret');
    }
  });

  it('accepts a display name in EMAIL_FROM', () => {
    expect(
      validateEnv({
        ...validConfig,
        EMAIL_FROM: 'Pacificvido <noreply@example.com>',
      }).EMAIL_FROM,
    ).toBe('Pacificvido <noreply@example.com>');
  });

  it('rejects a mailbox header that contains a line break', () => {
    expect(() =>
      validateEnv({
        ...validConfig,
        EMAIL_FROM: 'owner@example.com\nBcc: attacker@example.com',
      }),
    ).toThrow(
      'EMAIL_FROM must be an email address or a display name and address',
    );
  });

  it('accepts gmail SMTP settings in production', () => {
    expect(
      validateEnv({
        ...gmailConfig,
        NODE_ENV: 'production',
        FRONTEND_URL: 'https://pacificvido.example',
      }),
    ).toEqual({
      NODE_ENV: 'production',
      PORT: 3000,
      DATABASE_URL: gmailConfig.DATABASE_URL,
      FRONTEND_URL: 'https://pacificvido.example',
      EMAIL_FROM: 'Pacificvido <owner@gmail.com>',
      EMAIL_PROVIDER: 'gmail',
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_PORT: 465,
      SMTP_USER: 'owner@gmail.com',
      SMTP_PASSWORD: 'app-password-value',
      JWT_SECRET: TEST_JWT_SECRET,
    });
  });

  it('accepts STARTTLS on port 587 and a send-as alias', () => {
    const validated = validateEnv({
      ...gmailConfig,
      SMTP_PORT: '587',
      EMAIL_FROM: 'Pacificvido <alias@example.com>',
    });

    expect(validated.SMTP_PORT).toBe(587);
    expect(validated.EMAIL_FROM).toBe('Pacificvido <alias@example.com>');
  });

  it('rejects incomplete gmail settings without echoing the password or host', () => {
    const secret = 'super-secret-app-password';

    expect.assertions(6);
    try {
      validateEnv({
        ...validConfig,
        NODE_ENV: 'production',
        FRONTEND_URL: 'https://pacificvido.example',
        EMAIL_PROVIDER: 'gmail',
        EMAIL_FROM: 'Pacificvido <owner@gmail.com>',
        SMTP_HOST: 'smtp.evil.example',
        SMTP_PORT: '25',
        SMTP_PASSWORD: secret,
      });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const message = error instanceof Error ? error.message : '';
      expect(message).toContain(
        'SMTP_HOST must be smtp.gmail.com or smtp.googlemail.com when EMAIL_PROVIDER=gmail',
      );
      expect(message).toContain(
        'SMTP_PORT must be 465 or 587 when EMAIL_PROVIDER=gmail',
      );
      expect(message).toContain(
        'SMTP_USER is required when EMAIL_PROVIDER=gmail',
      );
      expect(message).not.toContain(secret);
      expect(message).not.toContain('evil');
    }
  });

  it('rejects a missing SMTP account and an invalid password without the secret', () => {
    const secret = 'super-secret-app-password';

    expect(() =>
      validateEnv({
        ...gmailConfig,
        SMTP_USER: '',
        SMTP_PASSWORD: `${secret}\nmore`,
      }),
    ).toThrow('SMTP_USER is required when EMAIL_PROVIDER=gmail');

    expect.assertions(3);
    try {
      validateEnv({
        ...gmailConfig,
        SMTP_PASSWORD: `${secret}\nmore`,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toContain('SMTP_PASSWORD is invalid');
      expect(message).not.toContain(secret);
    }
  });

  it('rejects a non-numeric SMTP port and a missing frontend URL', () => {
    expect(() =>
      validateEnv({
        ...gmailConfig,
        SMTP_PORT: 'abc',
      }),
    ).toThrow('SMTP_PORT must be an integer from 1 to 65535');
    expect(() =>
      validateEnv({
        ...gmailConfig,
        FRONTEND_URL: 'not a url',
      }),
    ).toThrow('FRONTEND_URL must be an absolute http(s) URL');
  });

  it('requires a strong JWT secret and does not echo it', () => {
    expect(() =>
      validateEnv({
        ...validConfig,
        JWT_SECRET: undefined,
      }),
    ).toThrow('JWT_SECRET is required');

    const shortSecret = 'short-secret-value';
    let shortMessage = '';
    try {
      validateEnv({
        ...validConfig,
        JWT_SECRET: shortSecret,
      });
    } catch (error: unknown) {
      shortMessage = error instanceof Error ? error.message : '';
    }
    expect(shortMessage).toContain('JWT_SECRET must be at least 32 characters');
    expect(shortMessage).not.toContain(shortSecret);

    const placeholder =
      'replace-with-a-random-string-of-at-least-32-characters';
    let placeholderMessage = '';
    try {
      validateEnv({
        ...validConfig,
        JWT_SECRET: placeholder,
      });
    } catch (error: unknown) {
      placeholderMessage = error instanceof Error ? error.message : '';
    }
    expect(placeholderMessage).toContain('JWT_SECRET is not strong enough');
    expect(placeholderMessage).not.toContain(placeholder);
  });

  it('matches the display-name sender with the SMTP account', () => {
    expect(
      mailboxMatches('Pacificvido <Owner@Gmail.com>', 'owner@gmail.com'),
    ).toBe(true);
    expect(
      mailboxMatches('Pacificvido <alias@example.com>', 'owner@gmail.com'),
    ).toBe(false);
  });
});
