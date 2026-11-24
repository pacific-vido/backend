import { Injectable } from '@nestjs/common';

export const RESEND_MIN_INTERVAL_MS = 60_000;
export const RESEND_MAX_PER_HOUR = 5;
export const RESEND_HOUR_MS = 60 * 60 * 1000;
export const RESEND_IP_MAX_PER_HOUR = 30;
export const RESEND_IP_WINDOW_MS = 60 * 60 * 1000;

const MAX_TRACKED_IPS = 10_000;

export function normalizeClientIp(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    return 'unknown';
  }
  return trimmed.startsWith('::ffff:')
    ? trimmed.slice('::ffff:'.length)
    : trimmed;
}

@Injectable()
export class ResendRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(key: string, now: Date): boolean {
    const cutoff = now.getTime() - RESEND_IP_WINDOW_MS;
    const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= RESEND_IP_MAX_PER_HOUR) {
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

    const cutoff = now.getTime() - RESEND_IP_WINDOW_MS;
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
