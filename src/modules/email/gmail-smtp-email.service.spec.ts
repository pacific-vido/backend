import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GmailSmtpEmailService } from './gmail-smtp-email.service.js';
import {
  SMTP_CONNECTION_TIMEOUT_MS,
  SMTP_DNS_TIMEOUT_MS,
  SMTP_GREETING_TIMEOUT_MS,
  SMTP_SOCKET_TIMEOUT_MS,
} from './gmail-transport.js';
import { composePasswordResetEmail } from './password-reset-email.js';
import { composeRoomInvitationEmail } from './room-invitation-email.js';
import { composeVerificationEmail } from './verification-email.js';

const sendMail = vi.hoisted(() => vi.fn());
const verify = vi.hoisted(() => vi.fn());
const closeTransport = vi.hoisted(() => vi.fn());
const createTransport = vi.hoisted(() =>
  vi.fn(() => ({ sendMail, verify, close: closeTransport })),
);

vi.mock('nodemailer', () => ({
  createTransport,
}));

const APP_PASSWORD = 'test-app-password';
const RAW_TOKEN = 'raw-secret-token-should-not-be-logged';

const messageInput = {
  to: 'john@example.com',
  displayName: 'John <script>',
  rawToken: RAW_TOKEN,
};

describe('GmailSmtpEmailService', () => {
  let log: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let errorLog: ReturnType<typeof vi.spyOn>;
  let consoleLog: ReturnType<typeof vi.spyOn>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  function logged(): string {
    return [log, warn, errorLog, consoleLog, consoleError]
      .flatMap((spy) => spy.mock.calls)
      .map((call) => call.map(String).join(' '))
      .join('\n');
  }

  beforeEach(() => {
    sendMail.mockReset();
    verify.mockReset();
    closeTransport.mockReset();
    createTransport.mockClear();
    sendMail.mockResolvedValue({});
    verify.mockResolvedValue(true);
    log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    warn.mockRestore();
    errorLog.mockRestore();
    consoleLog.mockRestore();
    consoleError.mockRestore();
  });

  it('opens implicit TLS on port 465 and STARTTLS on port 587', async () => {
    await new GmailSmtpEmailService(configOf()).sendEmailVerification(
      messageInput,
    );
    await new GmailSmtpEmailService(
      configOf({ SMTP_PORT: '587' }),
    ).sendEmailVerification(messageInput);

    expect(createTransport).toHaveBeenNthCalledWith(1, {
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      requireTLS: false,
      ignoreTLS: false,
      opportunisticTLS: false,
      auth: { user: 'owner@gmail.com', pass: APP_PASSWORD },
      connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
      greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      dnsTimeout: SMTP_DNS_TIMEOUT_MS,
      logger: false,
      debug: false,
      transactionLog: false,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    });
    expect(createTransport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        port: 587,
        secure: false,
        requireTLS: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      }),
    );
    expect(createTransport.mock.calls[0]?.[0]).not.toHaveProperty('url');
  });

  it('sends the shared text and html without logging the token or password', async () => {
    const expected = composeVerificationEmail({
      from: 'Pacificvido <owner@gmail.com>',
      frontendUrl: 'http://localhost:3001',
      to: messageInput.to,
      displayName: messageInput.displayName,
      rawToken: RAW_TOKEN,
    });

    await new GmailSmtpEmailService(configOf()).sendEmailVerification(
      messageInput,
    );

    expect(sendMail).toHaveBeenCalledWith({
      from: expected.from,
      to: expected.to,
      subject: expected.subject,
      text: expected.text,
      html: expected.html,
    });
    expect(expected.html).toContain('Hello John &lt;script&gt;');
    expect(expected.html).not.toContain('<script>');
    expect(expected.text).toContain(
      'http://localhost:3001/verify-email?token=raw-secret-token-should-not-be-logged',
    );
    expect(logged()).toContain('Gmail SMTP accepted a verification message');
    expect(logged()).not.toContain(RAW_TOKEN);
    expect(logged()).not.toContain(APP_PASSWORD);
    expect(logged()).not.toContain('john@example.com');
    expect(logged()).not.toContain('smtp://');
    expect(logged()).not.toContain('smtps://');
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends the password reset text and html without logging the token', async () => {
    const expected = composePasswordResetEmail({
      from: 'Pacificvido <owner@gmail.com>',
      frontendUrl: 'http://localhost:3001',
      to: messageInput.to,
      displayName: messageInput.displayName,
      rawToken: RAW_TOKEN,
    });

    await new GmailSmtpEmailService(configOf()).sendPasswordReset(messageInput);

    expect(sendMail).toHaveBeenCalledWith({
      from: expected.from,
      to: expected.to,
      subject: 'Reset your Pacificvido password',
      text: expected.text,
      html: expected.html,
    });
    expect(expected.html).toContain('Hello John &lt;script&gt;');
    expect(expected.html).not.toContain('<script>');
    expect(expected.text).toContain(
      'http://localhost:3001/reset-password?token=raw-secret-token-should-not-be-logged',
    );
    expect(logged()).toContain('Gmail SMTP accepted a password reset message');
    expect(logged()).not.toContain(RAW_TOKEN);
    expect(logged()).not.toContain(APP_PASSWORD);
    expect(logged()).not.toContain('john@example.com');
  });

  it('sends a room invitation without logging the token', async () => {
    const expected = composeRoomInvitationEmail({
      from: 'Pacificvido <owner@gmail.com>',
      frontendUrl: 'http://localhost:3001',
      to: messageInput.to,
      inviterDisplayName: messageInput.displayName,
      roomTitle: 'Training <script>',
      grantedRole: 'VIEWER',
      rawToken: RAW_TOKEN,
    });

    await new GmailSmtpEmailService(configOf()).sendRoomInvitation({
      to: messageInput.to,
      inviterDisplayName: messageInput.displayName,
      roomTitle: 'Training <script>',
      grantedRole: 'VIEWER',
      rawToken: RAW_TOKEN,
    });

    expect(sendMail).toHaveBeenCalledWith({
      from: expected.from,
      to: expected.to,
      subject: expected.subject,
      text: expected.text,
      html: expected.html,
    });
    expect(expected.html).not.toContain('<script>');
    expect(logged()).toContain('Gmail SMTP accepted a room invitation message');
    expect(logged()).not.toContain(RAW_TOKEN);
    expect(logged()).not.toContain('john@example.com');
  });

  it('reuses one transport and reports an alias without the addresses', async () => {
    const service = new GmailSmtpEmailService(
      configOf({ EMAIL_FROM: 'Pacificvido <alias@example.com>' }),
    );

    await service.sendEmailVerification(messageInput);
    await service.sendEmailVerification(messageInput);

    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'EMAIL_FROM mailbox differs from SMTP_USER; Gmail delivers it only for an allowed send-as alias',
    );
    expect(logged()).not.toContain('alias@example.com');
    expect(logged()).not.toContain('owner@gmail.com');
    expect(logged()).not.toContain(APP_PASSWORD);
  });

  it('maps authentication, connection, timeout, rejection, and outage failures', async () => {
    const cases = [
      {
        name: 'SmtpAuthenticationError',
        failure: Object.assign(new Error(`535 ${APP_PASSWORD} ${RAW_TOKEN}`), {
          code: 'EAUTH',
          responseCode: 535,
        }),
      },
      {
        name: 'SmtpConnectionError',
        failure: Object.assign(new Error(`connect ${APP_PASSWORD}`), {
          code: 'ECONNECTION',
        }),
      },
      {
        name: 'SmtpTimeoutError',
        failure: Object.assign(
          new Error(`Greeting never received ${APP_PASSWORD} ${RAW_TOKEN}`),
          { code: 'ETIMEDOUT', timeoutType: 'GREETING_TIMEOUT' },
        ),
      },
      {
        name: 'SmtpRejectedError',
        failure: Object.assign(new Error(`550 ${RAW_TOKEN}`), {
          code: 'EENVELOPE',
          responseCode: 550,
        }),
      },
      {
        name: 'SmtpUnavailableError',
        failure: Object.assign(new Error('421 try again'), {
          responseCode: 421,
        }),
      },
    ];

    for (const entry of cases) {
      sendMail.mockRejectedValueOnce(entry.failure);
      const service = new GmailSmtpEmailService(configOf());
      await expect(
        service.sendEmailVerification(messageInput),
      ).rejects.toMatchObject({
        name: entry.name,
        message: 'Email delivery failed',
      });
    }

    expect(logged()).not.toContain(APP_PASSWORD);
    expect(logged()).not.toContain(RAW_TOKEN);
    expect(logged()).not.toContain('smtp://');
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('checks the connection without sending mail', async () => {
    const service = new GmailSmtpEmailService(configOf());

    await service.verifyConnection();

    expect(verify).toHaveBeenCalledOnce();
    expect(sendMail).not.toHaveBeenCalled();
    expect(logged()).not.toContain(APP_PASSWORD);
    expect(logged()).not.toContain(RAW_TOKEN);

    verify.mockRejectedValueOnce(
      Object.assign(new Error(`534 ${APP_PASSWORD}`), {
        code: 'EAUTH',
        responseCode: 534,
      }),
    );
    await expect(service.verifyConnection()).rejects.toMatchObject({
      name: 'SmtpAuthenticationError',
      message: 'Email delivery failed',
    });
    expect(sendMail).not.toHaveBeenCalled();
    expect(logged()).not.toContain(APP_PASSWORD);
  });

  it('does not open a connection for a host or port outside the Gmail profile', async () => {
    await expect(
      new GmailSmtpEmailService(
        configOf({ SMTP_HOST: 'smtp.evil.example' }),
      ).sendEmailVerification(messageInput),
    ).rejects.toThrow('SMTP_HOST is not a Gmail SMTP server');
    await expect(
      new GmailSmtpEmailService(
        configOf({ SMTP_PORT: 25 }),
      ).sendEmailVerification(messageInput),
    ).rejects.toThrow('SMTP_PORT is not supported');

    expect(createTransport).not.toHaveBeenCalled();
    expect(logged()).not.toContain('evil');
    expect(logged()).not.toContain(APP_PASSWORD);
  });
});

function configOf(
  overrides: Record<string, string | number> = {},
): ConfigService {
  const values: Record<string, string | number> = {
    EMAIL_FROM: 'Pacificvido <owner@gmail.com>',
    FRONTEND_URL: 'http://localhost:3001',
    SMTP_HOST: 'smtp.gmail.com',
    SMTP_PORT: 465,
    SMTP_USER: 'owner@gmail.com',
    SMTP_PASSWORD: APP_PASSWORD,
    ...overrides,
  };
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
