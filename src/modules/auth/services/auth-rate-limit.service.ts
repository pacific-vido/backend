import { Injectable } from '@nestjs/common';

export const LOGIN_MAX_ATTEMPTS = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const REFRESH_MAX_ATTEMPTS = 60;
export const REFRESH_WINDOW_MS = 15 * 60 * 1000;
export const CHANGE_PASSWORD_MAX_ATTEMPTS = 5;
export const CHANGE_PASSWORD_WINDOW_MS = 15 * 60 * 1000;

const MAX_TRACKED_KEYS = 10_000;

export type AuthRateLimitScope = 'login' | 'refresh' | 'change-password';

const SCOPE_LIMITS: Record<
  AuthRateLimitScope,
  { max: number; windowMs: number }
> = {
  login: { max: LOGIN_MAX_ATTEMPTS, windowMs: LOGIN_WINDOW_MS },
  refresh: { max: REFRESH_MAX_ATTEMPTS, windowMs: REFRESH_WINDOW_MS },
  'change-password': {
    max: CHANGE_PASSWORD_MAX_ATTEMPTS,
    windowMs: CHANGE_PASSWORD_WINDOW_MS,
  },
};

/**
 * Process-local brake for login, refresh, and password change. It is not shared
 * across instances, resets on restart, and drops the oldest keys after 10,000.
 * Password change is keyed by the authenticated user id, not by a forwarded IP.
 */
@Injectable()
export class AuthRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(scope: AuthRateLimitScope, clientKey: string, now: Date): boolean {
    const limit = SCOPE_LIMITS[scope];
    const bucket = `${scope}:${clientKey}`;
    const cutoff = now.getTime() - limit.windowMs;
    const recent = (this.hits.get(bucket) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= limit.max) {
      this.hits.set(bucket, recent);
      return false;
    }
    recent.push(now.getTime());
    this.hits.set(bucket, recent);
    this.prune(now);
    return true;
  }

  private prune(now: Date): void {
    if (this.hits.size <= MAX_TRACKED_KEYS) {
      return;
    }
    for (const [key, stamps] of this.hits) {
      const cutoff = now.getTime() - windowForKey(key);
      if (stamps.every((stamp) => stamp <= cutoff)) {
        this.hits.delete(key);
      }
    }
    while (this.hits.size > MAX_TRACKED_KEYS) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.hits.delete(oldest);
    }
  }
}

function windowForKey(key: string): number {
  if (key.startsWith('refresh:')) {
    return REFRESH_WINDOW_MS;
  }
  if (key.startsWith('change-password:')) {
    return CHANGE_PASSWORD_WINDOW_MS;
  }
  return LOGIN_WINDOW_MS;
}
