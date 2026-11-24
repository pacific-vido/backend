import { Injectable } from '@nestjs/common';

export const PASSWORD_RESET_MIN_INTERVAL_MS = 60_000;
export const PASSWORD_RESET_MAX_PER_HOUR = 5;
export const PASSWORD_RESET_HOUR_MS = 60 * 60 * 1000;
export const PASSWORD_RESET_IP_MAX_PER_HOUR = 30;
export const PASSWORD_RESET_IP_WINDOW_MS = 60 * 60 * 1000;

const MAX_TRACKED_IPS = 10_000;

/**
 * Process-local brake for forgot-password requests. It is not shared across
 * instances, resets on restart, and drops the oldest keys after 10,000.
 * Per-account limits use `auth_tokens.created_at` and are shared.
 */
@Injectable()
export class PasswordResetRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(key: string, now: Date): boolean {
    const cutoff = now.getTime() - PASSWORD_RESET_IP_WINDOW_MS;
    const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= PASSWORD_RESET_IP_MAX_PER_HOUR) {
      this.hits.set(key, recent);
      return false;
    }

    recent.push(now.getTime());
    this.hits.set(key, recent);
    this.prune(now);
    return true;
  }

  private prune(now: Date): void {
    if (this.hits.size <= MAX_TRACKED_IPS) {
      return;
    }

    const cutoff = now.getTime() - PASSWORD_RESET_IP_WINDOW_MS;
    for (const [key, stamps] of this.hits) {
      if (stamps.every((stamp) => stamp <= cutoff)) {
        this.hits.delete(key);
      }
    }

    while (this.hits.size > MAX_TRACKED_IPS) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this.hits.delete(oldest);
    }
  }
}
