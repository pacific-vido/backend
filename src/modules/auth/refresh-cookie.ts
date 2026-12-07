import type { CookieOptions, Response } from 'express';
import {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_TTL_MS,
} from './session.constants.js';

/**
 * Localhost storefront and API are the same site, so Lax is sent on credentialed
 * fetch. Production Railway hosts are different sites (`railway.app` is a public
 * suffix). Lax is not sent on that cross-site fetch, and a reload then has no
 * refresh cookie because the access JWT lives only in tab memory. None + Secure
 * lets the browser store and send it. Partitioned keeps it in the top-level
 * site's jar when unpartitioned third-party cookies are blocked. CSRF for None
 * is the Origin check on refresh and logout.
 */
export function refreshCookieOptions(nodeEnv: string): CookieOptions {
  const crossSite = nodeEnv === 'production';
  return {
    httpOnly: true,
    secure: crossSite,
    sameSite: crossSite ? 'none' : 'lax',
    partitioned: crossSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TTL_MS,
  };
}

export function appendRefreshCookie(
  response: Response,
  rawToken: string,
  nodeEnv: string,
): void {
  response.cookie(REFRESH_COOKIE_NAME, rawToken, refreshCookieOptions(nodeEnv));
}

export function clearRefreshCookie(response: Response, nodeEnv: string): void {
  const options = refreshCookieOptions(nodeEnv);
  response.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: options.httpOnly,
    secure: options.secure,
    sameSite: options.sameSite,
    partitioned: options.partitioned,
    path: options.path,
  });
}

export function readRefreshCookie(
  header: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(header) ? header.join(';') : header;
  return readNamedCookie(raw, REFRESH_COOKIE_NAME);
}

function readNamedCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (header === undefined || header.length === 0 || header.length > 4_096) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    if (part.slice(0, separator).trim() !== name) {
      continue;
    }
    const value = part.slice(separator + 1).trim();
    if (value.length === 0 || value.length > 256) {
      return undefined;
    }
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
