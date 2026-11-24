import { describe, expect, it } from 'vitest';
import {
  buildEmailVerificationUrl,
  composeVerificationEmail,
} from './verification-email.js';

describe('verification email', () => {
  it('encodes the token in the frontend verification link', () => {
    const rawToken = 'a b&c=?';
    const url = buildEmailVerificationUrl('http://localhost:3001/', rawToken);

    expect(new URL(url).searchParams.get('token')).toBe(rawToken);
    expect(url.startsWith('http://localhost:3001/verify-email?token=')).toBe(
      true,
    );
  });

  it('builds text and html versions without interpreting the display name as markup', () => {
    const message = composeVerificationEmail({
      from: 'noreply@example.com',
      frontendUrl: 'https://pacificvido.example',
      to: 'john@example.com',
      displayName: 'John <script>',
      rawToken: 'raw-secret-token',
    });

    expect(message.from).toBe('noreply@example.com');
    expect(message.to).toBe('john@example.com');
    expect(message.subject).toBe('Verify your email for Pacificvido');
    expect(message.text).toContain('Hello John <script>,');
    expect(message.text).toContain(
      'https://pacificvido.example/verify-email?token=raw-secret-token',
    );
    expect(message.html).toContain('Hello John &lt;script&gt;,');
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain(
      'href="https://pacificvido.example/verify-email?token=raw-secret-token"',
    );
  });
});
