import { ConfigService } from '@nestjs/config';
import {
  GMAIL_EMAIL_PROVIDER,
  LOG_EMAIL_PROVIDER,
} from '../../config/env.validation.js';
import { EmailService } from './email.service.js';
import { GmailSmtpEmailService } from './gmail-smtp-email.service.js';
import { LogEmailService } from './log-email.service.js';

export function createEmailService(configService: ConfigService): EmailService {
  const provider = configService.getOrThrow<string>('EMAIL_PROVIDER');
  const nodeEnv = configService.getOrThrow<string>('NODE_ENV');

  if (provider === LOG_EMAIL_PROVIDER) {
    if (nodeEnv === 'production') {
      throw new Error('EMAIL_PROVIDER=log is not allowed in production');
    }
    return new LogEmailService(configService);
  }

  if (provider === GMAIL_EMAIL_PROVIDER) {
    return new GmailSmtpEmailService(configService);
  }

  throw new Error('EMAIL_PROVIDER is not supported');
}
