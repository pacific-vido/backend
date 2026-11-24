export interface VerificationEmailContent {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface VerificationEmailInput {
  from: string;
  frontendUrl: string;
  to: string;
  displayName: string;
  rawToken: string;
}

export function buildEmailVerificationUrl(
  frontendUrl: string,
  rawToken: string,
): string {
  const base = frontendUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/verify-email`);
  url.searchParams.set('token', rawToken);
  return url.toString();
}

export function composeVerificationEmail(
  input: VerificationEmailInput,
): VerificationEmailContent {
  const verificationUrl = buildEmailVerificationUrl(
    input.frontendUrl,
    input.rawToken,
  );
  const displayName = singleLine(input.displayName);
  const subject = 'Verify your email for Pacificvido';
  const text = [
    `Hello ${displayName},`,
    '',
    'Verify your email by opening this link:',
    verificationUrl,
    '',
    'This link expires in 24 hours. If you did not create a Pacificvido account, you can ignore this message.',
  ].join('\n');
  const html = [
    `<p>Hello ${escapeHtml(displayName)},</p>`,
    `<p><a href="${escapeHtml(verificationUrl)}">Verify your email</a></p>`,
    '<p>This link expires in 24 hours. If you did not create a Pacificvido account, you can ignore this message.</p>',
  ].join('');

  return {
    from: input.from,
    to: input.to,
    subject,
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
