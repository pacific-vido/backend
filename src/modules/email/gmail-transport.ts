import type { SMTPTransportOptions } from 'nodemailer';
import {
  GMAIL_SMTP_HOSTS,
  GMAIL_SMTP_PORTS,
} from '../../config/env.validation.js';

export const SMTP_CONNECTION_TIMEOUT_MS = 10_000;
export const SMTP_GREETING_TIMEOUT_MS = 10_000;
export const SMTP_SOCKET_TIMEOUT_MS = 20_000;
export const SMTP_DNS_TIMEOUT_MS = 10_000;

export interface GmailTransportConfig {
  host: string;
  port: number | string;
  user: string;
  password: string;
}

export function buildGmailTransportOptions(
  config: GmailTransportConfig,
): SMTPTransportOptions {
  const port = parseGmailPort(config.port);
  const host = config.host.trim().toLowerCase();
  if (!GMAIL_SMTP_HOSTS.some((allowed) => allowed === host)) {
    throw new Error('SMTP_HOST is not a Gmail SMTP server');
  }
  if (config.user.trim().length === 0 || config.password.length === 0) {
    throw new Error('Gmail SMTP configuration is incomplete');
  }

  const secure = port === 465;
  return {
    host,
    port,
    secure,
    requireTLS: !secure,
    ignoreTLS: false,
    opportunisticTLS: false,
    auth: {
      user: config.user.trim(),
      pass: config.password,
    },
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    dnsTimeout: SMTP_DNS_TIMEOUT_MS,
    logger: false,
    debug: false,
    transactionLog: false,
    tls: {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
  };
}

function parseGmailPort(value: number | string): number {
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    throw new Error('SMTP_PORT is not supported');
  }
  const port = typeof value === 'number' ? value : Number(value.trim());
  if (!GMAIL_SMTP_PORTS.some((allowed) => allowed === port)) {
    throw new Error('SMTP_PORT is not supported');
  }
  return port;
}
