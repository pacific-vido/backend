import type { VerificationEmailContent } from './verification-email.js';

export const PASSWORD_RESET_SUBJECT = 'Reset your Pacificvido password';

export interface PasswordResetEmailInput {
  from: string;
  frontendUrl: string;
  to: string;
  displayName: string;
  rawToken: string;
}

export function buildPasswordResetUrl(
  frontendUrl: string,
  rawToken: string,
): string {
  const base = frontendUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/reset-password`);
  url.searchParams.set('token', rawToken);
  return url.toString();
}

export function composePasswordResetEmail(
  input: PasswordResetEmailInput,
): VerificationEmailContent {
  const resetUrl = buildPasswordResetUrl(input.frontendUrl, input.rawToken);
  const displayName = singleLine(input.displayName);
  const text = [
    `Hello ${displayName},`,
    '',
    'Reset your Pacificvido password by opening this link:',
    resetUrl,
    '',
    'This link expires in 30 minutes and can be used once. If you did not request a password reset, you can ignore this message.',
  ].join('\n');
  const html = [
    `<p>Hello ${escapeHtml(displayName)},</p>`,
    `<p><a href="${escapeHtml(resetUrl)}">Reset your password</a></p>`,
    '<p>This link expires in 30 minutes and can be used once. If you did not request a password reset, you can ignore this message.</p>',
  ].join('');

  return {
    from: input.from,
    to: input.to,
    subject: PASSWORD_RESET_SUBJECT,
    text,
    html,
  };
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
