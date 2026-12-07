import { ConfigService } from '@nestjs/config';
import { composePasswordResetEmail } from './password-reset-email.js';
import { composeRoomInvitationEmail } from './room-invitation-email.js';
import { composeVerificationEmail } from './verification-email.js';
import type { VerificationEmailContent } from './verification-email.js';

export interface EmailVerificationInput {
  to: string;
  displayName: string;
  rawToken: string;
}

export interface PasswordResetEmailRequest {
  to: string;
  displayName: string;
  rawToken: string;
}

export interface RoomInvitationEmailRequest {
  to: string;
  inviterDisplayName: string;
  roomTitle: string;
  grantedRole: 'EDITOR' | 'VIEWER';
  rawToken: string;
}

export abstract class EmailService {
  constructor(protected readonly configService: ConfigService) {}

  async sendEmailVerification(input: EmailVerificationInput): Promise<void> {
    const message = composeVerificationEmail({
      from: this.configService.getOrThrow<string>('EMAIL_FROM'),
      frontendUrl: this.configService.getOrThrow<string>('FRONTEND_URL'),
      to: input.to,
      displayName: input.displayName,
      rawToken: input.rawToken,
    });
    await this.deliver(message);
  }

  async sendPasswordReset(input: PasswordResetEmailRequest): Promise<void> {
    const message = composePasswordResetEmail({
      from: this.configService.getOrThrow<string>('EMAIL_FROM'),
      frontendUrl: this.configService.getOrThrow<string>('FRONTEND_URL'),
      to: input.to,
      displayName: input.displayName,
      rawToken: input.rawToken,
    });
    await this.deliver(message);
  }

  async sendRoomInvitation(input: RoomInvitationEmailRequest): Promise<void> {
    const message = composeRoomInvitationEmail({
      from: this.configService.getOrThrow<string>('EMAIL_FROM'),
      frontendUrl: this.configService.getOrThrow<string>('FRONTEND_URL'),
      to: input.to,
      inviterDisplayName: input.inviterDisplayName,
      roomTitle: input.roomTitle,
      grantedRole: input.grantedRole,
      rawToken: input.rawToken,
    });
    await this.deliver(message);
  }

  protected abstract deliver(message: VerificationEmailContent): Promise<void>;
}
