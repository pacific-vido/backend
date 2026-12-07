import { describe, expect, it } from 'vitest';
import {
  REFRESH_COOKIE_PATH,
  REFRESH_TTL_MS,
} from './session.constants.js';
import {
  readRefreshCookie,
  refreshCookieOptions,
} from './refresh-cookie.js';

describe('refresh cookies', () => {
  it('uses a partitioned cross-site cookie in production and lax on localhost', () => {
    expect(refreshCookieOptions('production')).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_TTL_MS,
    });
    expect(refreshCookieOptions('development')).toEqual({
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      partitioned: false,
      path: REFRESH_COOKIE_PATH,
      maxAge: REFRESH_TTL_MS,
    });
    expect(refreshCookieOptions('test').sameSite).toBe('lax');
    expect(refreshCookieOptions('test').partitioned).toBe(false);
  });

  it('reads only the refresh cookie and rejects a broken encoding', () => {
    expect(
      readRefreshCookie('theme=dark; refresh_token=abc-def_123; other=1'),
    ).toBe('abc-def_123');
    expect(readRefreshCookie('refresh_token=%E0%A4%A')).toBeUndefined();
    expect(readRefreshCookie(undefined)).toBeUndefined();
  });
});
