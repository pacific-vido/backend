import type { VerificationEmailContent } from './verification-email.js';

export const ROOM_INVITATION_SUBJECT = 'You are invited to a Pacificvido room';

export interface RoomInvitationEmailInput {
  from: string;
  frontendUrl: string;
  to: string;
  inviterDisplayName: string;
  roomTitle: string;
  grantedRole: 'EDITOR' | 'VIEWER';
  rawToken: string;
}

export function buildRoomInvitationUrl(
  frontendUrl: string,
  rawToken: string,
): string {
  const base = frontendUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/invitations/accept`);
  url.searchParams.set('token', rawToken);
  return url.toString();
}

export function composeRoomInvitationEmail(
  input: RoomInvitationEmailInput,
): VerificationEmailContent {
  const acceptUrl = buildRoomInvitationUrl(input.frontendUrl, input.rawToken);
  const inviter = singleLine(input.inviterDisplayName);
  const title = singleLine(input.roomTitle);
  const role = input.grantedRole === 'EDITOR' ? 'an editor' : 'a viewer';
  const text = [
    'Hello,',
    '',
    `${inviter} invited you to the Pacificvido room "${title}" as ${role}.`,
    '',
    'Open this link to accept the invitation:',
    acceptUrl,
    '',
    'This link expires in 7 days and can be used once. If you were not expecting it, you can ignore this message.',
  ].join('\n');
  const html = [
    '<p>Hello,</p>',
    `<p>${escapeHtml(inviter)} invited you to the Pacificvido room &quot;${escapeHtml(title)}&quot; as ${role}.</p>`,
    `<p><a href="${escapeHtml(acceptUrl)}">Accept the invitation</a></p>`,
    '<p>This link expires in 7 days and can be used once. If you were not expecting it, you can ignore this message.</p>',
  ].join('');

  return {
    from: input.from,
    to: input.to,
    subject: ROOM_INVITATION_SUBJECT,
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
