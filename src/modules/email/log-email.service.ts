import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service.js';
import { PASSWORD_RESET_SUBJECT } from './password-reset-email.js';
import { ROOM_INVITATION_SUBJECT } from './room-invitation-email.js';
import type { VerificationEmailContent } from './verification-email.js';

@Injectable()
export class LogEmailService extends EmailService {
  private readonly logger = new Logger(LogEmailService.name);

  constructor(configService: ConfigService) {
    super(configService);
  }

  protected async deliver(message: VerificationEmailContent): Promise<void> {
    const accepted = acceptanceMessage(message);
    if (accepted === undefined) {
      throw new Error('Email is incomplete');
    }
    this.logger.log(accepted);
  }
}

function acceptanceMessage(
  message: VerificationEmailContent,
): string | undefined {
  if (message.from.length === 0 || message.to.length === 0) {
    return undefined;
  }
  if (
    message.subject === 'Verify your email for Pacificvido' &&
    message.text.includes('/verify-email?token=') &&
    message.html.includes('/verify-email?token=')
  ) {
    return 'Development email adapter accepted a verification message';
  }
  if (
    message.subject === PASSWORD_RESET_SUBJECT &&
    message.text.includes('/reset-password?token=') &&
    message.html.includes('/reset-password?token=')
  ) {
    return 'Development email adapter accepted a password reset message';
  }
  if (
    message.subject === ROOM_INVITATION_SUBJECT &&
    message.text.includes('/invitations/accept?token=') &&
    message.html.includes('/invitations/accept?token=')
  ) {
    return 'Development email adapter accepted a room invitation message';
  }
  return undefined;
}
