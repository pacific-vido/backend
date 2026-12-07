import { describe, expect, it } from 'vitest';
import {
  ROOM_INVITATION_SUBJECT,
  buildRoomInvitationUrl,
  composeRoomInvitationEmail,
} from './room-invitation-email.js';

describe('room invitation email', () => {
  it('builds a frontend accept link and escapes the room title', () => {
    const rawToken = 'raw-secret-token-should-stay-in-the-link';
    const message = composeRoomInvitationEmail({
      from: 'Pacificvido <noreply@example.com>',
      frontendUrl: 'http://localhost:3001/',
      to: 'guest@example.com',
      inviterDisplayName: 'Ada\nLovelace',
      roomTitle: 'Room <script> & "notes"',
      grantedRole: 'EDITOR',
      rawToken,
    });

    expect(message.subject).toBe(ROOM_INVITATION_SUBJECT);
    expect(message.to).toBe('guest@example.com');
    expect(message.text).toContain('Ada Lovelace');
    expect(message.text).toContain('as an editor');
    expect(message.text).toContain(
      buildRoomInvitationUrl('http://localhost:3001', rawToken),
    );
    expect(message.text).not.toContain('\nLovelace');
    expect(message.html).toContain('Room &lt;script&gt; &amp; &quot;notes&quot;');
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('as an editor');
    expect(message.text).toContain('7 days');
  });

  it('describes a viewer invitation', () => {
    const message = composeRoomInvitationEmail({
      from: 'noreply@example.com',
      frontendUrl: 'https://app.example',
      to: 'guest@example.com',
      inviterDisplayName: 'Ada',
      roomTitle: 'Notes',
      grantedRole: 'VIEWER',
      rawToken: 'viewer-token',
    });

    expect(message.text).toContain('as a viewer');
    expect(message.html).toContain('as a viewer');
  });
});
