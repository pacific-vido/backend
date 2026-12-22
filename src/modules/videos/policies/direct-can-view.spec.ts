import { describe, expect, it } from 'vitest';
import { decideDirectPlayback } from './direct-can-view.js';

const owner = 'owner-1';
const viewer = 'viewer-1';

function video(
  overrides: Partial<{
    ownerId: string;
    deletedAt: Date | null;
    moderationStatus: string;
    processingStatus: string;
    visibility: string;
  }> = {},
) {
  return {
    ownerId: owner,
    deletedAt: null,
    moderationStatus: 'CLEAR',
    processingStatus: 'READY',
    visibility: 'PRIVATE',
    ...overrides,
  };
}

describe('direct playback canView', () => {
  it('allows the owner of a READY video and marks a non-READY owner as not_ready', () => {
    expect(
      decideDirectPlayback({ actorId: owner, video: video(), roomGrant: false }),
    ).toBe('allow');
    expect(
      decideDirectPlayback({
        actorId: owner,
        video: video({ processingStatus: 'PROCESSING' }),
        roomGrant: false,
      }),
    ).toBe('not_ready');
  });

  it('hides deleted and playback-blocked videos even from the owner', () => {
    expect(
      decideDirectPlayback({
        actorId: owner,
        video: video({ deletedAt: new Date() }),
        roomGrant: false,
      }),
    ).toBe('deny');
    expect(
      decideDirectPlayback({
        actorId: owner,
        video: video({ moderationStatus: 'PLAYBACK_BLOCKED' }),
        roomGrant: true,
      }),
    ).toBe('deny');
  });

  it('allows READY PUBLIC and UNLISTED for strangers and anonymous viewers', () => {
    expect(
      decideDirectPlayback({
        actorId: viewer,
        video: video({ visibility: 'PUBLIC' }),
        roomGrant: false,
      }),
    ).toBe('allow');
    expect(
      decideDirectPlayback({
        actorId: null,
        video: video({ visibility: 'UNLISTED' }),
        roomGrant: false,
      }),
    ).toBe('allow');
  });

  it('does not disclose a non-READY PUBLIC video to anyone except the owner path', () => {
    expect(
      decideDirectPlayback({
        actorId: viewer,
        video: video({ visibility: 'PUBLIC', processingStatus: 'PROCESSING' }),
        roomGrant: false,
      }),
    ).toBe('deny');
    expect(
      decideDirectPlayback({
        actorId: null,
        video: video({ visibility: 'UNLISTED', processingStatus: 'FAILED' }),
        roomGrant: false,
      }),
    ).toBe('deny');
  });

  it('allows PRIVATE READY only with a server-side room grant', () => {
    expect(
      decideDirectPlayback({
        actorId: viewer,
        video: video(),
        roomGrant: true,
      }),
    ).toBe('allow');
    expect(
      decideDirectPlayback({
        actorId: viewer,
        video: video(),
        roomGrant: false,
      }),
    ).toBe('deny');
    expect(
      decideDirectPlayback({
        actorId: null,
        video: video(),
        roomGrant: true,
      }),
    ).toBe('deny');
  });

  it('keeps HIDDEN_FROM_FEED playable on a direct PUBLIC link', () => {
    expect(
      decideDirectPlayback({
        actorId: null,
        video: video({
          visibility: 'PUBLIC',
          moderationStatus: 'HIDDEN_FROM_FEED',
        }),
        roomGrant: false,
      }),
    ).toBe('allow');
  });
});
