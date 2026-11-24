import { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { createEmailService } from './email.factory.js';
import { GmailSmtpEmailService } from './gmail-smtp-email.service.js';
import { LogEmailService } from './log-email.service.js';

function configOf(values: Record<string, string>): ConfigService {
  return {
    getOrThrow: (key: string) => {
      const value = values[key];
      if (value === undefined) {
        throw new Error(`Missing ${key}`);
      }
      return value;
    },
  } as ConfigService;
}

describe('createEmailService', () => {
  it('uses the log adapter in development and test', () => {
    const service = createEmailService(
      configOf({ EMAIL_PROVIDER: 'log', NODE_ENV: 'test' }),
    );

    expect(service).toBeInstanceOf(LogEmailService);
  });

  it('refuses the log adapter in production', () => {
    expect(() =>
      createEmailService(
        configOf({ EMAIL_PROVIDER: 'log', NODE_ENV: 'production' }),
      ),
    ).toThrow('EMAIL_PROVIDER=log is not allowed in production');
  });

  it('uses the gmail adapter in development and production', () => {
    expect(
      createEmailService(
        configOf({ EMAIL_PROVIDER: 'gmail', NODE_ENV: 'development' }),
      ),
    ).toBeInstanceOf(GmailSmtpEmailService);
    expect(
      createEmailService(
        configOf({ EMAIL_PROVIDER: 'gmail', NODE_ENV: 'production' }),
      ),
    ).toBeInstanceOf(GmailSmtpEmailService);
  });

  it('refuses an unknown provider instead of falling back to the log adapter', () => {
    expect(() =>
      createEmailService(
        configOf({ EMAIL_PROVIDER: 'smtp', NODE_ENV: 'development' }),
      ),
    ).toThrow('EMAIL_PROVIDER is not supported');
  });
});
