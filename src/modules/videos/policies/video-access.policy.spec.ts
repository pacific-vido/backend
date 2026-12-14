import { describe, expect, it } from 'vitest';
import {
  ownsVideo,
  placementDecision,
  processingAllowed,
} from './video-access.policy.js';

describe('video access policy', () => {
  it('grants ownership only to the token subject', () => {
    expect(ownsVideo('user-1', 'user-1')).toBe(true);
    expect(ownsVideo('moderator', 'user-1')).toBe(false);
    expect(ownsVideo('super-admin', 'user-1')).toBe(false);
  });

  it('lets an owner or editor place a video and refuses a viewer or stranger', () => {
    expect(placementDecision('OWNER')).toBe('ok');
    expect(placementDecision('EDITOR')).toBe('ok');
    expect(placementDecision('VIEWER')).toBe('forbidden');
    expect(placementDecision(null)).toBe('missing');
  });

  it('does not queue processing after deletion, disablement, or a playback block', () => {
    expect(
      processingAllowed({
        deletedAt: null,
        disabledAt: null,
        moderationStatus: 'CLEAR',
      }),
    ).toBe(true);
    expect(
      processingAllowed({
        deletedAt: new Date(),
        disabledAt: null,
        moderationStatus: 'CLEAR',
      }),
    ).toBe(false);
    expect(
      processingAllowed({
        deletedAt: null,
        disabledAt: new Date(),
        moderationStatus: 'CLEAR',
      }),
    ).toBe(false);
    expect(
      processingAllowed({
        deletedAt: null,
        disabledAt: null,
        moderationStatus: 'PLAYBACK_BLOCKED',
      }),
    ).toBe(false);
  });
});
