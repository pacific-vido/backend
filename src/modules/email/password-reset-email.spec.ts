import { describe, expect, it } from 'vitest';
import {
  PASSWORD_RESET_SUBJECT,
  buildPasswordResetUrl,
  composePasswordResetEmail,
} from './password-reset-email.js';

describe('password reset email', () => {
  it('encodes the token in the frontend reset link', () => {
    const rawToken = 'a b&c=?';
    const url = buildPasswordResetUrl('http://localhost:3001/', rawToken);

    expect(new URL(url).searchParams.get('token')).toBe(rawToken);
    expect(url.startsWith('http://localhost:3001/reset-password?token=')).toBe(
      true,
    );
    expect(url).not.toContain('a b&c=?');
  });

  it('builds text and html versions without interpreting the display name as markup', () => {
    const message = composePasswordResetEmail({
      from: 'noreply@example.com',
      frontendUrl: 'https://pacificvido.example',
      to: 'john@example.com',
      displayName: 'John <script>\nSmith',
      rawToken: 'raw-secret-token',
    });

    expect(message.from).toBe('noreply@example.com');
    expect(message.to).toBe('john@example.com');
    expect(message.subject).toBe(PASSWORD_RESET_SUBJECT);
    expect(message.subject).toBe('Reset your Pacificvido password');
    expect(message.text).toContain('Hello John <script> Smith,');
    expect(message.text).not.toContain('John <script>\n');
    expect(message.text).toContain(
      'https://pacificvido.example/reset-password?token=raw-secret-token',
    );
    expect(message.html).toContain('Hello John &lt;script&gt; Smith,');
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain(
      'href="https://pacificvido.example/reset-password?token=raw-secret-token"',
    );
    expect(message.html).toContain('30 minutes');
    expect(message.text).toContain('30 minutes');
  });
});
