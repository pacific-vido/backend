import { Injectable } from '@nestjs/common';
import {
  PLAYBACK_RATE_MAX_ANONYMOUS,
  PLAYBACK_RATE_MAX_AUTHENTICATED,
  PLAYBACK_RATE_WINDOW_MS,
} from './playback-timing.js';

const MAX_TRACKED_KEYS = 10_000;

/**
 * Process-local brake for playback URL issuance. Authenticated callers are
 * keyed by user id. Anonymous callers are keyed by the immediate peer
 * address. VIDEO-020.
 */
@Injectable()
export class PlaybackRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(key: string, authenticated: boolean, now: Date): boolean {
    const max = authenticated
      ? PLAYBACK_RATE_MAX_AUTHENTICATED
      : PLAYBACK_RATE_MAX_ANONYMOUS;
    const cutoff = now.getTime() - PLAYBACK_RATE_WINDOW_MS;
    const recent = (this.hits.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now.getTime());
    this.hits.set(key, recent);
    this.prune(now);
    return true;
  }

  private prune(now: Date): void {
    if (this.hits.size <= MAX_TRACKED_KEYS) {
      return;
    }
    const cutoff = now.getTime() - PLAYBACK_RATE_WINDOW_MS;
    for (const [key, stamps] of this.hits) {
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
