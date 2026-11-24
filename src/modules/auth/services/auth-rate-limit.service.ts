import { Injectable } from '@nestjs/common';

export const LOGIN_MAX_ATTEMPTS = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const REFRESH_MAX_ATTEMPTS = 60;
export const REFRESH_WINDOW_MS = 15 * 60 * 1000;

const MAX_TRACKED_KEYS = 10_000;

export type AuthRateLimitScope = 'login' | 'refresh';

/**
 * Process-local brake for login and refresh. It is not shared across instances,
 * resets on restart, and drops the oldest keys after 10,000.
 */
@Injectable()
export class AuthRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(scope: AuthRateLimitScope, clientKey: string, now: Date): boolean {
    const limit = scope === 'login' ? LOGIN_MAX_ATTEMPTS : REFRESH_MAX_ATTEMPTS;
    const windowMs = scope === 'login' ? LOGIN_WINDOW_MS : REFRESH_WINDOW_MS;
    const bucket = `${scope}:${clientKey}`;
    const cutoff = now.getTime() - windowMs;
    const recent = (this.hits.get(bucket) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= limit) {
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
    const loginCutoff = now.getTime() - LOGIN_WINDOW_MS;
    const refreshCutoff = now.getTime() - REFRESH_WINDOW_MS;
    for (const [key, stamps] of this.hits) {
      const cutoff = key.startsWith('refresh:') ? refreshCutoff : loginCutoff;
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
