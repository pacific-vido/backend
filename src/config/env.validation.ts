import {
  DEV_VIDEO_BUCKET,
  PROD_VIDEO_BUCKET,
} from '../modules/storage/storage.constants.js';

const NODE_ENVS = ['development', 'test', 'production'] as const;

export type NodeEnv = (typeof NODE_ENVS)[number];

export const LOG_EMAIL_PROVIDER = 'log';
export const GMAIL_EMAIL_PROVIDER = 'gmail';

export const GMAIL_SMTP_HOSTS = [
  'smtp.gmail.com',
  'smtp.googlemail.com',
] as const;

export const GMAIL_SMTP_PORTS = [465, 587] as const;

// `log` does not send mail and is rejected in production.
// `gmail` sends through SMTP. Register another provider here and in createEmailService.
const SUPPORTED_EMAIL_PROVIDERS = [
  LOG_EMAIL_PROVIDER,
  GMAIL_EMAIL_PROVIDER,
] as const;

export interface R2Environment {
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET: typeof DEV_VIDEO_BUCKET | typeof PROD_VIDEO_BUCKET;
  R2_ENDPOINT: string;
}

export interface EnvironmentVariables {
  NODE_ENV: NodeEnv;
  PORT: number;
  DATABASE_URL: string;
  FRONTEND_URL: string;
  EMAIL_FROM: string;
  EMAIL_PROVIDER: string;
  SMTP_HOST?: string;
  SMTP_PORT?: number;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
  JWT_SECRET: string;
  r2: R2Environment | null;
}

interface MailboxHeader {
  address: string;
  formatted: string;
}

interface GmailSmtpSettings {
  SMTP_HOST: string;
  SMTP_PORT: number;
  SMTP_USER: string;
  SMTP_PASSWORD: string;
}

function isNodeEnv(value: unknown): value is NodeEnv {
  return typeof value === 'string' && NODE_ENVS.some((env) => env === value);
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const errors: string[] = [];

  if (!isNodeEnv(config.NODE_ENV)) {
    errors.push('NODE_ENV must be one of: development, test, production');
  }

  const port = Number(config.PORT);
  if (
    config.PORT === undefined ||
    config.PORT === '' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    errors.push('PORT must be an integer from 1 to 65535');
  }

  if (
    typeof config.DATABASE_URL !== 'string' ||
    !/^postgres(?:ql)?:\/\/\S+$/i.test(config.DATABASE_URL)
  ) {
    errors.push('DATABASE_URL must be a PostgreSQL connection URL');
  }

  const frontendUrl = parseFrontendUrl(config.FRONTEND_URL);
  if (frontendUrl === undefined) {
    errors.push('FRONTEND_URL must be an absolute http(s) URL');
  } else if (
    config.NODE_ENV === 'production' &&
    frontendUrl.protocol !== 'https:'
  ) {
    errors.push('FRONTEND_URL must use https in production');
  }

  const emailFrom = parseMailboxHeader(config.EMAIL_FROM);
  if (!emailFrom) {
    errors.push(
      'EMAIL_FROM must be an email address or a display name and address',
    );
  }

  const providerSupported =
    typeof config.EMAIL_PROVIDER === 'string' &&
    SUPPORTED_EMAIL_PROVIDERS.some(
      (provider) => provider === config.EMAIL_PROVIDER,
    );
  if (!providerSupported) {
    errors.push('EMAIL_PROVIDER is not supported');
  } else if (
    config.NODE_ENV === 'production' &&
    config.EMAIL_PROVIDER === LOG_EMAIL_PROVIDER
  ) {
    errors.push('EMAIL_PROVIDER=log is not allowed in production');
  }

  const smtp =
    config.EMAIL_PROVIDER === GMAIL_EMAIL_PROVIDER
      ? readGmailSmtp(config, errors)
      : undefined;

  const jwtSecret = readJwtSecret(config.JWT_SECRET, errors);
  const r2 = readOptionalR2(config, errors);

  if (errors.length > 0) {
    throw new Error(`Invalid environment: ${errors.join('; ')}`);
  }

  const variables: EnvironmentVariables = {
    NODE_ENV: config.NODE_ENV as NodeEnv,
    PORT: port,
    DATABASE_URL: config.DATABASE_URL as string,
    FRONTEND_URL: normalizeFrontendUrl(frontendUrl as URL),
    EMAIL_FROM: (emailFrom as MailboxHeader).formatted,
    EMAIL_PROVIDER: config.EMAIL_PROVIDER as string,
    JWT_SECRET: jwtSecret as string,
    r2,
  };
  if (smtp === undefined) {
    return variables;
  }
  return {
    ...variables,
    SMTP_HOST: smtp.SMTP_HOST,
    SMTP_PORT: smtp.SMTP_PORT,
    SMTP_USER: smtp.SMTP_USER,
    SMTP_PASSWORD: smtp.SMTP_PASSWORD,
  };
}

export function mailboxMatches(from: string, account: string): boolean {
  const parsedFrom = parseMailboxHeader(from);
  const parsedAccount = parseMailboxHeader(account);
  if (!parsedFrom || !parsedAccount) {
    return false;
  }
  return (
    parsedFrom.address.toLowerCase() === parsedAccount.address.toLowerCase()
  );
}

function readGmailSmtp(
  config: Record<string, unknown>,
  errors: string[],
): GmailSmtpSettings | undefined {
  const host = readSmtpHost(config.SMTP_HOST, errors);
  const smtpPort = readSmtpPort(config.SMTP_PORT, errors);
  const user = readSmtpUser(config.SMTP_USER, errors);
  const password = readSmtpPassword(config.SMTP_PASSWORD, errors);
  if (
    host === undefined ||
    smtpPort === undefined ||
    user === undefined ||
    password === undefined
  ) {
    return undefined;
  }
  return {
    SMTP_HOST: host,
    SMTP_PORT: smtpPort,
    SMTP_USER: user,
    SMTP_PASSWORD: password,
  };
}

function readSmtpHost(value: unknown, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push('SMTP_HOST is required when EMAIL_PROVIDER=gmail');
    return undefined;
  }
  const host = value.trim().toLowerCase();
  if (!GMAIL_SMTP_HOSTS.some((allowed) => allowed === host)) {
    errors.push(
      'SMTP_HOST must be smtp.gmail.com or smtp.googlemail.com when EMAIL_PROVIDER=gmail',
    );
    return undefined;
  }
  return host;
}

function readSmtpPort(value: unknown, errors: string[]): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    errors.push('SMTP_PORT must be an integer from 1 to 65535');
    return undefined;
  }
  const raw = typeof value === 'number' ? String(value) : value.trim();
  if (!/^\d+$/.test(raw)) {
    errors.push('SMTP_PORT must be an integer from 1 to 65535');
    return undefined;
  }
  const smtpPort = Number(raw);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    errors.push('SMTP_PORT must be an integer from 1 to 65535');
    return undefined;
  }
  if (!GMAIL_SMTP_PORTS.some((allowed) => allowed === smtpPort)) {
    errors.push('SMTP_PORT must be 465 or 587 when EMAIL_PROVIDER=gmail');
    return undefined;
  }
  return smtpPort;
}

function readSmtpUser(value: unknown, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push('SMTP_USER is required when EMAIL_PROVIDER=gmail');
    return undefined;
  }
  const user = value.trim();
  if (!isEmailAddress(user)) {
    errors.push('SMTP_USER must be an email address');
    return undefined;
  }
  return user;
}

const JWT_SECRET_PLACEHOLDER_PREFIX = 'replace-with';

function readJwtSecret(value: unknown, errors: string[]): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    errors.push('JWT_SECRET is required');
    return undefined;
  }
  if (value.length < 32) {
    errors.push('JWT_SECRET must be at least 32 characters');
    return undefined;
  }
  if (
    value.length > 256 ||
    value.trim() !== value ||
    hasControlCharacter(value) ||
    !isStrongJwtSecret(value)
  ) {
    errors.push('JWT_SECRET is not strong enough');
    return undefined;
  }
  return value;
}

function isStrongJwtSecret(value: string): boolean {
  const lowered = value.toLowerCase();
  if (lowered.startsWith(JWT_SECRET_PLACEHOLDER_PREFIX)) {
    return false;
  }
  return new Set(value).size >= 16;
}

function readSmtpPassword(
  value: unknown,
  errors: string[],
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    errors.push('SMTP_PASSWORD is required when EMAIL_PROVIDER=gmail');
    return undefined;
  }
  if (
    value.length > 256 ||
    value.trim().length === 0 ||
    /[\r\n\0]/.test(value)
  ) {
    errors.push('SMTP_PASSWORD is invalid');
    return undefined;
  }
  return value;
}

function parseFrontendUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return undefined;
  }
  return url;
}

function normalizeFrontendUrl(url: URL): string {
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname === '' ? '' : pathname}`;
}

function parseMailboxHeader(value: unknown): MailboxHeader | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 320 ||
    hasControlCharacter(value)
  ) {
    return undefined;
  }
  let trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (isEmailAddress(trimmed)) {
    return { address: trimmed, formatted: trimmed };
  }
  const match = /^(?<name>.+?)\s*<(?<address>[^<>]+)>$/.exec(trimmed);
  if (!match?.groups) {
    return undefined;
  }
  const name = match.groups.name
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim();
  const address = match.groups.address.trim();
  if (!isDisplayName(name) || !isEmailAddress(address)) {
    return undefined;
  }
  return { address, formatted: `${name} <${address}>` };
}

function isDisplayName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 80 &&
    !hasControlCharacter(value) &&
    !/[<>"\\]/.test(value)
  );
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
}

const R2_FIELDS = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'R2_ENDPOINT',
] as const;

const R2_ACCESS_KEY = /^[A-Za-z0-9]{16,128}$/;
const R2_SECRET = /^[!-~]{32,256}$/;
const R2_ACCOUNT = /^[a-f0-9]{32}$/;

function readOptionalR2(
  config: Record<string, unknown>,
  errors: string[],
): R2Environment | null {
  const present = R2_FIELDS.filter((field) => !isBlank(config[field]));
  if (present.length === 0) {
    return null;
  }
  const missing = R2_FIELDS.filter((field) => isBlank(config[field]));
  if (missing.length > 0) {
    errors.push(`R2 configuration is incomplete: ${missing.join(', ')}`);
  }

  const accountId = readR2Account(config.R2_ACCOUNT_ID, errors);
  const accessKeyId = readR2Token(
    config.R2_ACCESS_KEY_ID,
    R2_ACCESS_KEY,
    'R2_ACCESS_KEY_ID',
    errors,
  );
  const secretAccessKey = readR2Token(
    config.R2_SECRET_ACCESS_KEY,
    R2_SECRET,
    'R2_SECRET_ACCESS_KEY',
    errors,
  );
  const bucket = readR2Bucket(config, errors);
  const endpoint =
    accountId === undefined
      ? undefined
      : readR2Endpoint(config.R2_ENDPOINT, accountId, errors);
  if (
    accountId === undefined ||
    accessKeyId === undefined ||
    secretAccessKey === undefined ||
    bucket === undefined ||
    endpoint === undefined
  ) {
    return null;
  }
  return {
    R2_ACCOUNT_ID: accountId,
    R2_ACCESS_KEY_ID: accessKeyId,
    R2_SECRET_ACCESS_KEY: secretAccessKey,
    R2_BUCKET: bucket,
    R2_ENDPOINT: endpoint,
  };
}

function readR2Account(value: unknown, errors: string[]): string | undefined {
  if (isBlank(value)) {
    return undefined;
  }
  if (typeof value !== 'string' || !R2_ACCOUNT.test(value)) {
    errors.push('R2_ACCOUNT_ID is invalid');
    return undefined;
  }
  return value;
}

function readR2Token(
  value: unknown,
  pattern: RegExp,
  name: string,
  errors: string[],
): string | undefined {
  if (isBlank(value)) {
    return undefined;
  }
  if (typeof value !== 'string' || !pattern.test(value)) {
    errors.push(`${name} is invalid`);
    return undefined;
  }
  return value;
}

function readR2Bucket(
  config: Record<string, unknown>,
  errors: string[],
): R2Environment['R2_BUCKET'] | undefined {
  const value = config.R2_BUCKET;
  if (isBlank(value)) {
    return undefined;
  }
  if (typeof value !== 'string' || !isBucketName(value)) {
    errors.push('R2_BUCKET is invalid');
    return undefined;
  }
  if (!isNodeEnv(config.NODE_ENV)) {
    return undefined;
  }
  const expected =
    config.NODE_ENV === 'production' ? PROD_VIDEO_BUCKET : DEV_VIDEO_BUCKET;
  if (value !== expected) {
    errors.push('R2_BUCKET does not match NODE_ENV');
    return undefined;
  }
  return value;
}

function readR2Endpoint(
  value: unknown,
  accountId: string,
  errors: string[],
): string | undefined {
  if (isBlank(value)) {
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push('R2_ENDPOINT must be an https URL');
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    errors.push('R2_ENDPOINT must be an https URL');
    return undefined;
  }
  if (url.protocol !== 'https:') {
    errors.push('R2_ENDPOINT must be an https URL');
    return undefined;
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.port !== '' ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    errors.push(
      'R2_ENDPOINT must not include credentials, a port, a path, or a query',
    );
    return undefined;
  }
  if (url.hostname !== `${accountId}.r2.cloudflarestorage.com`) {
    errors.push('R2_ENDPOINT does not match R2_ACCOUNT_ID');
    return undefined;
  }
  return `https://${url.hostname}`;
}

function isBucketName(value: string): boolean {
  return (
    value.length >= 3 &&
    value.length <= 63 &&
    /^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(value) &&
    !value.includes('..') &&
    !/^\d+\.\d+\.\d+\.\d+$/.test(value)
  );
}

function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  return typeof value === 'string' && value.trim().length === 0;
}

function isEmailAddress(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 254 &&
    !/[\r\n]/.test(value) &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}
