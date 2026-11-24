import path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { config as loadEnvFile } from 'dotenv';
import {
  GMAIL_EMAIL_PROVIDER,
  mailboxMatches,
  validateEnv,
} from '../../config/env.validation.js';
import {
  GMAIL_SENDER_ALIAS_MESSAGE,
  GMAIL_SENDER_ALIGNED_MESSAGE,
  GmailSmtpEmailService,
} from './gmail-smtp-email.service.js';

export function isDirectExecution(
  entry: string | undefined,
  filename: string,
): boolean {
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  return path.resolve(entry) === filename;
}

if (isDirectExecution(process.argv[1], import.meta.filename)) {
  const exitCode = await verifySmtp();
  process.exit(exitCode);
}

async function verifySmtp(): Promise<number> {
  const loaded = loadEnvFile({ quiet: true });
  if (loaded.error && !isMissingEnvFile(loaded.error)) {
    console.error('Could not read the environment file');
    return 1;
  }

  let service: GmailSmtpEmailService | undefined;
  try {
    const validated = validateEnv(process.env);
    if (
      validated.EMAIL_PROVIDER !== GMAIL_EMAIL_PROVIDER ||
      validated.SMTP_USER === undefined
    ) {
      console.error('EMAIL_PROVIDER=gmail is required for SMTP verification');
      return 1;
    }

    service = new GmailSmtpEmailService(new ConfigService(validated));
    await service.verifyConnection();
    console.log(
      mailboxMatches(validated.EMAIL_FROM, validated.SMTP_USER)
        ? GMAIL_SENDER_ALIGNED_MESSAGE
        : GMAIL_SENDER_ALIAS_MESSAGE,
    );
    return 0;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.startsWith('Invalid environment:')
    ) {
      console.error(error.message);
    } else {
      const name = error instanceof Error ? error.name : 'Error';
      console.error(`SMTP verification failed (${name})`);
    }
    return 1;
  } finally {
    service?.close();
  }
}

function isMissingEnvFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
