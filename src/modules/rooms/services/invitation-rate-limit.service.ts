import { Injectable } from '@nestjs/common';

export const INVITATION_CREATE_MAX_ATTEMPTS = 20;
export const INVITATION_CREATE_WINDOW_MS = 60 * 60 * 1000;

const MAX_TRACKED_KEYS = 10_000;

/**
 * Process-local brake for invitation creation, keyed by the authenticated
 * user id. It is not shared across instances, resets on restart, and drops
 * the oldest keys after 10,000. It does not read a forwarded address.
 */
@Injectable()
export class InvitationRateLimitService {
  private readonly hits = new Map<string, number[]>();

  tryConsume(actorId: string, now: Date): boolean {
    const cutoff = now.getTime() - INVITATION_CREATE_WINDOW_MS;
    const recent = (this.hits.get(actorId) ?? []).filter(
      (stamp) => stamp > cutoff,
    );
    if (recent.length >= INVITATION_CREATE_MAX_ATTEMPTS) {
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
    const cutoff = now.getTime() - INVITATION_CREATE_WINDOW_MS;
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
