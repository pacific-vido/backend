import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport } from 'nodemailer';
import type { SMTPTransportOptions } from 'nodemailer';
import { mailboxMatches } from '../../config/env.validation.js';
import { EmailService } from './email.service.js';
import { buildGmailTransportOptions } from './gmail-transport.js';
import { PASSWORD_RESET_SUBJECT } from './password-reset-email.js';
import { ROOM_INVITATION_SUBJECT } from './room-invitation-email.js';
import { classifySmtpFailure } from './smtp-failure.js';
import type { VerificationEmailContent } from './verification-email.js';

export const GMAIL_ACCEPTED_LOG = 'Gmail SMTP accepted a verification message';

export const GMAIL_SENDER_ALIAS_WARNING =
  'EMAIL_FROM mailbox differs from SMTP_USER; Gmail delivers it only for an allowed send-as alias';

export const GMAIL_SENDER_ALIGNED_MESSAGE =
  'SMTP connection verified. Sender mailbox matches the SMTP account.';

export const GMAIL_SENDER_ALIAS_MESSAGE =
  'SMTP connection verified. Sender mailbox differs from the SMTP account; Gmail delivers it only for an allowed send-as alias.';

interface SmtpClient {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
  verify(): Promise<unknown>;
  close?: () => void;
}

@Injectable()
export class GmailSmtpEmailService extends EmailService {
  private readonly logger = new Logger(GmailSmtpEmailService.name);
  private transporter: SmtpClient | undefined;
  private senderNoted = false;

  constructor(configService: ConfigService) {
    super(configService);
  }

  async verifyConnection(): Promise<void> {
    this.noteSenderAlignment();
    const transport = this.transport();
    try {
      await transport.verify();
    } catch (error: unknown) {
      throw classifySmtpFailure(error);
    }
  }

  close(): void {
    if (this.transporter && typeof this.transporter.close === 'function') {
      this.transporter.close();
    }
    this.transporter = undefined;
  }

  protected async deliver(message: VerificationEmailContent): Promise<void> {
    this.noteSenderAlignment();
    const transport = this.transport();
    try {
      await transport.sendMail({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    } catch (error: unknown) {
      throw classifySmtpFailure(error);
    }
    this.logger.log(gmailAcceptanceLog(message.subject));
  }

  private transport(): SmtpClient {
    if (!this.transporter) {
      this.transporter = openTransport(this.transportOptions());
    }
    return this.transporter;
  }

  private transportOptions(): SMTPTransportOptions {
    return buildGmailTransportOptions({
      host: this.configService.getOrThrow<string>('SMTP_HOST'),
      port: this.configService.getOrThrow<number | string>('SMTP_PORT'),
      user: this.configService.getOrThrow<string>('SMTP_USER'),
      password: this.configService.getOrThrow<string>('SMTP_PASSWORD'),
    });
  }

  private noteSenderAlignment(): void {
    if (this.senderNoted) {
      return;
    }
    this.senderNoted = true;
    const from = this.configService.getOrThrow<string>('EMAIL_FROM');
    const account = this.configService.getOrThrow<string>('SMTP_USER');
    if (!mailboxMatches(from, account)) {
      this.logger.warn(GMAIL_SENDER_ALIAS_WARNING);
    }
  }
}

function gmailAcceptanceLog(subject: string): string {
  if (subject === PASSWORD_RESET_SUBJECT) {
    return 'Gmail SMTP accepted a password reset message';
  }
  if (subject === ROOM_INVITATION_SUBJECT) {
    return 'Gmail SMTP accepted a room invitation message';
  }
  return GMAIL_ACCEPTED_LOG;
}

function openTransport(options: SMTPTransportOptions): SmtpClient {
  return createTransport(options) as SmtpClient;
}
