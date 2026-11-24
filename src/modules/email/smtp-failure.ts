const SMTP_FAILURE_NAMES = {
  authentication: 'SmtpAuthenticationError',
  connection: 'SmtpConnectionError',
  timeout: 'SmtpTimeoutError',
  rejected: 'SmtpRejectedError',
  unavailable: 'SmtpUnavailableError',
  delivery: 'SmtpDeliveryError',
} as const;

type SmtpFailureKind = keyof typeof SMTP_FAILURE_NAMES;

const CONNECTION_CODES = new Set([
  'ECONNECTION',
  'ESOCKET',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EDNS',
  'EPIPE',
]);

const AUTH_RESPONSE_CODES = new Set([530, 534, 535]);
const UNAVAILABLE_RESPONSE_CODES = new Set([421, 450, 451, 452, 454]);

export class EmailDeliveryError extends Error {
  constructor(kind: SmtpFailureKind) {
    super('Email delivery failed');
    this.name = SMTP_FAILURE_NAMES[kind];
  }
}

export function classifySmtpFailure(error: unknown): EmailDeliveryError {
  const code = readCode(error);
  const responseCode = readResponseCode(error);

  if (isTimeout(error, code)) {
    return new EmailDeliveryError('timeout');
  }
  if (
    code === 'EAUTH' ||
    (responseCode !== undefined && AUTH_RESPONSE_CODES.has(responseCode))
  ) {
    return new EmailDeliveryError('authentication');
  }
  if (
    responseCode !== undefined &&
    UNAVAILABLE_RESPONSE_CODES.has(responseCode)
  ) {
    return new EmailDeliveryError('unavailable');
  }
  if (
    code === 'EENVELOPE' ||
    code === 'EMESSAGE' ||
    (responseCode !== undefined && responseCode >= 500 && responseCode <= 599)
  ) {
    return new EmailDeliveryError('rejected');
  }
  if (code !== undefined && CONNECTION_CODES.has(code)) {
    return new EmailDeliveryError('connection');
  }
  return new EmailDeliveryError('delivery');
}

function isTimeout(error: unknown, code: string | undefined): boolean {
  if (code === 'ETIMEDOUT' || code === 'ETIMEOUT') {
    return true;
  }
  return readStringField(error, 'timeoutType') !== undefined;
}

function readCode(error: unknown): string | undefined {
  const direct = readStringField(error, 'code');
  if (direct !== undefined) {
    return direct;
  }
  if (typeof error !== 'object' || error === null || !('cause' in error)) {
    return undefined;
  }
  return readStringField((error as { cause?: unknown }).cause, 'code');
}

function readResponseCode(error: unknown): number | undefined {
  const direct = readResponseCodeField(error);
  if (direct !== undefined) {
    return direct;
  }
  if (typeof error !== 'object' || error === null || !('cause' in error)) {
    return undefined;
  }
  return readResponseCodeField((error as { cause?: unknown }).cause);
}

function readResponseCodeField(error: unknown): number | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('responseCode' in error)
  ) {
    return undefined;
  }
  const value = (error as { responseCode?: unknown }).responseCode;
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string' && /^\d{3}$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

function readStringField(error: unknown, field: string): string | undefined {
  if (typeof error !== 'object' || error === null || !(field in error)) {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
