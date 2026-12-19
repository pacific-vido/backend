import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploadSessionsService } from './upload-sessions.service.js';
import { UploadSweeperService } from './upload-sweeper.service.js';
import {
  resolveVideoUploads,
  uploadActorAllowed,
  uploadSweeperScope,
  VIDEO_UPLOADS_CONFIRM,
} from './upload-access.js';

const ALLOWED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const VIDEO = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const JOB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('production upload access', () => {
  afterEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.VIDEO_UPLOADS;
    delete process.env.VIDEO_UPLOAD_CANARY_USER_ID;
    delete process.env.VIDEO_UPLOADS_CONFIRM;
    delete process.env.UPLOAD_SWEEPER;
    delete process.env.UPLOAD_SWEEPER_CONFIRM;
  });

  it('keeps production uploads off until a mode is set', () => {
    expect(resolveVideoUploads({ NODE_ENV: 'production' })).toEqual({ mode: 'off' });
    expect(resolveVideoUploads({ NODE_ENV: 'test' })).toEqual({ mode: 'open' });
    expect(
      uploadActorAllowed({ mode: 'off' }, ALLOWED, 'continue'),
    ).toBe(false);
    expect(uploadActorAllowed({ mode: 'off' }, ALLOWED, 'abort')).toBe(true);
  });

  it('allows only the server canary user to continue an upload', () => {
    const access = resolveVideoUploads({
      NODE_ENV: 'production',
      VIDEO_UPLOADS: 'canary',
      VIDEO_UPLOAD_CANARY_USER_ID: ALLOWED.toUpperCase(),
    });
    expect(access).toEqual({ mode: 'canary', userId: ALLOWED });
    expect(uploadActorAllowed(access, ALLOWED, 'continue')).toBe(true);
    expect(uploadActorAllowed(access, OTHER, 'continue')).toBe(false);
    expect(uploadActorAllowed(access, OTHER, 'abort')).toBe(true);
    expect(
      resolveVideoUploads({
        NODE_ENV: 'production',
        VIDEO_UPLOADS: 'canary',
        VIDEO_UPLOAD_CANARY_USER_ID: 'not-a-uuid',
      }),
    ).toEqual({ mode: 'off' });
  });

  it('does not open uploads for everyone without the confirm token', () => {
    expect(resolveVideoUploads({ NODE_ENV: 'production', VIDEO_UPLOADS: 'enabled' })).toEqual({
      mode: 'off',
    });
    expect(
      resolveVideoUploads({
        NODE_ENV: 'production',
        VIDEO_UPLOADS: 'enabled',
        VIDEO_UPLOADS_CONFIRM: VIDEO_UPLOADS_CONFIRM,
      }),
    ).toEqual({ mode: 'enabled' });
  });

  it('does not sweep production sessions just because storage is configured', () => {
    expect(uploadSweeperScope({ NODE_ENV: 'production', UPLOAD_SWEEPER: 'on' })).toEqual({
      allowed: false,
    });
    expect(
      uploadSweeperScope({
        NODE_ENV: 'production',
        UPLOAD_SWEEPER: 'on',
        UPLOAD_SWEEPER_CONFIRM: 'pacificvido-upload-sweeper',
        VIDEO_UPLOADS: 'canary',
        VIDEO_UPLOAD_CANARY_USER_ID: ALLOWED,
      }),
    ).toEqual({ allowed: true, ownerId: ALLOWED });
    expect(uploadSweeperScope({ NODE_ENV: 'test' })).toEqual({ allowed: true, ownerId: null });
  });

  it('rejects another user before a new upload and still allows abort', async () => {
    process.env.NODE_ENV = 'production';
    process.env.VIDEO_UPLOADS = 'canary';
    process.env.VIDEO_UPLOAD_CANARY_USER_ID = ALLOWED;
    const claim = vi.fn().mockResolvedValue({
      type: 'terminal',
      snapshot: {
        videoId: VIDEO,
        sessionId: JOB,
        status: 'ABORTED',
        processingStatus: 'FAILED',
        errorCode: 'UPLOAD_ABORTED',
      },
    });
    const sessions = new UploadSessionsService(
      { claim } as never,
      {} as never,
      { isEnabled: () => true } as never,
      { tryConsume: () => true } as never,
    );
    await expect(
      sessions.createUpload(OTHER, VIDEO, {
        declaredByteSize: '10',
        mimeType: 'video/mp4',
        fileFingerprint: 'a'.repeat(64),
      }, undefined),
    ).rejects.toMatchObject({
      response: { code: 'FORBIDDEN', message: 'Video uploads are disabled.' },
    });
    expect(claim).not.toHaveBeenCalled();
    await sessions.abort(OTHER, VIDEO, JOB);
    expect(claim).toHaveBeenCalledWith(OTHER, VIDEO, JOB, 'ABORT', expect.any(Date));
  });

  it('does not collect production sessions when the sweeper is not confirmed', async () => {
    process.env.NODE_ENV = 'production';
    const findMany = vi.fn();
    const sweeper = new UploadSweeperService(
      { videoUploadSession: { findMany } } as never,
      {} as never,
      {} as never,
      { isEnabled: () => true } as never,
    );
    await expect(sweeper.sweep()).resolves.toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});
