import { Injectable } from '@nestjs/common';
import {
  UPLOAD_PART_RATE_MAX,
  UPLOAD_PART_RATE_WINDOW_MS,
} from './upload-timing.js';

const MAX_TRACKED_KEYS = 10_000;

/**
 * Process-local brake for presigned part URLs, keyed by the authenticated
 * user id. It is not shared across API instances, resets on restart, and
 * does not read a forwarded address. VIDEO-020.
 */
@Injectable()
export class UploadRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(actorId: string, now: Date): boolean {
    const cutoff = now.getTime() - UPLOAD_PART_RATE_WINDOW_MS;
    const recent = (this.hits.get(actorId) ?? []).filter(
      (stamp) => stamp > cutoff,
    );
    if (recent.length >= UPLOAD_PART_RATE_MAX) {
      this.hits.set(actorId, recent);
      return false;
    }
    recent.push(now.getTime());
    this.hits.set(actorId, recent);
    this.prune(now);
    return true;
  }

  private prune(now: Date): void {
    if (this.hits.size <= MAX_TRACKED_KEYS) {
      return;
    }
    const cutoff = now.getTime() - UPLOAD_PART_RATE_WINDOW_MS;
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
