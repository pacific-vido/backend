import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogEmailService } from './log-email.service.js';

describe('LogEmailService', () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
  });

  it('accepts a verification message without logging the raw token', async () => {
    const rawToken = 'raw-secret-token-should-not-be-logged';
    const config = {
      getOrThrow: (key: string) => {
        const values: Record<string, string> = {
          EMAIL_FROM: 'noreply@example.com',
          FRONTEND_URL: 'http://localhost:3001',
        };
        const value = values[key];
        if (value === undefined) {
          throw new Error(`Missing ${key}`);
        }
        return value;
      },
    } as ConfigService;

    await new LogEmailService(config).sendEmailVerification({
      to: 'john@example.com',
      displayName: 'John Smith',
      rawToken,
    });

    const logged = log.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    expect(logged).toContain(
      'Development email adapter accepted a verification message',
    );
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain('verify-email?token=');
    expect(logged).not.toContain('john@example.com');
  });

  it('accepts a password reset message without logging the raw token', async () => {
    const rawToken = 'reset-secret-token-should-not-be-logged';
    const config = {
      getOrThrow: (key: string) => {
        const values: Record<string, string> = {
          EMAIL_FROM: 'noreply@example.com',
          FRONTEND_URL: 'http://localhost:3001',
        };
        const value = values[key];
        if (value === undefined) {
          throw new Error(`Missing ${key}`);
        }
        return value;
      },
    } as ConfigService;

    await new LogEmailService(config).sendPasswordReset({
      to: 'john@example.com',
      displayName: 'John <script>',
      rawToken,
    });

    const logged = log.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    expect(logged).toContain(
      'Development email adapter accepted a password reset message',
    );
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain('reset-password?token=');
    expect(logged).not.toContain('john@example.com');
    expect(logged).not.toContain('<script>');
  });

  it('accepts a room invitation message without logging the raw token', async () => {
    const rawToken = 'invite-secret-token-should-not-be-logged';
    const config = {
      getOrThrow: (key: string) => {
        const values: Record<string, string> = {
          EMAIL_FROM: 'noreply@example.com',
          FRONTEND_URL: 'http://localhost:3001',
        };
        const value = values[key];
        if (value === undefined) {
          throw new Error(`Missing ${key}`);
        }
        return value;
      },
    } as ConfigService;

    await new LogEmailService(config).sendRoomInvitation({
      to: 'guest@example.com',
      inviterDisplayName: 'Ada <script>',
      roomTitle: 'Training',
      grantedRole: 'EDITOR',
      rawToken,
    });

    const logged = log.mock.calls
      .map((call) => call.map(String).join(' '))
      .join('\n');
    expect(logged).toContain(
      'Development email adapter accepted a room invitation message',
    );
    expect(logged).not.toContain(rawToken);
    expect(logged).not.toContain('invitations/accept?token=');
    expect(logged).not.toContain('guest@example.com');
    expect(logged).not.toContain('<script>');
  });
});
