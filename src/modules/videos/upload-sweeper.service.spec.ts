import { afterEach, describe, expect, it, vi } from 'vitest';
import { VideoUploadSessionStatus } from '../../generated/prisma/client.js';
import { UploadSweeperService } from './upload-sweeper.service.js';
import { SWEEP_INTERVAL_MS } from './upload-timing.js';

describe('UploadSweeperService', () => {
  it('does nothing when storage is not configured', async () => {
    const prisma = { videoUploadSession: { findMany: vi.fn() } };
    const sweeper = new UploadSweeperService(
      prisma as never,
      {} as never,
      {} as never,
      { isEnabled: () => false } as never,
    );
    await expect(sweeper.sweep()).resolves.toBe(0);
    expect(prisma.videoUploadSession.findMany).not.toHaveBeenCalled();
  });

  it('does not run a second cycle while the first cycle is still working', async () => {
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        { id: '22222222-2222-4222-8222-222222222222' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const recoverInitializing = vi.fn(async () => {
      await blocked;
      return 'absent' as const;
    });
    const sweeper = new UploadSweeperService(
      { videoUploadSession: { findMany } } as never,
      {} as never,
      { recoverInitializing } as never,
      { isEnabled: () => true } as never,
    );
    const now = new Date('2026-06-01T12:00:00.000Z');
    const first = sweeper.sweep(now);
    await vi.waitFor(() => {
      expect(recoverInitializing).toHaveBeenCalledTimes(1);
    });
    await expect(sweeper.sweep(now)).resolves.toBe(0);
    release?.();
    await expect(first).resolves.toBe(1);
    expect(findMany).toHaveBeenCalled();
    expect(VideoUploadSessionStatus.INITIALIZING).toBe('INITIALIZING');
  });

  it('does not start a timer without storage, in tests, or when the sweeper is off', async () => {
    vi.useFakeTimers();
    const previousNode = process.env.NODE_ENV;
    const previousFlag = process.env.UPLOAD_SWEEPER;
    try {
      process.env.NODE_ENV = 'development';
      delete process.env.UPLOAD_SWEEPER;
      const disabled = sweeperWith({ isEnabled: () => false });
      const disabledSweep = vi.spyOn(disabled, 'sweep').mockResolvedValue(0);
      disabled.onModuleInit();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      expect(disabledSweep).not.toHaveBeenCalled();

      process.env.UPLOAD_SWEEPER = 'off';
      const flagged = sweeperWith({ isEnabled: () => true });
      const flaggedSweep = vi.spyOn(flagged, 'sweep').mockResolvedValue(0);
      flagged.onModuleInit();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      expect(flaggedSweep).not.toHaveBeenCalled();

      delete process.env.UPLOAD_SWEEPER;
      process.env.NODE_ENV = 'test';
      const tested = sweeperWith({ isEnabled: () => true });
      const testedSweep = vi.spyOn(tested, 'sweep').mockResolvedValue(0);
      tested.onModuleInit();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      expect(testedSweep).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previousNode;
      if (previousFlag === undefined) {
        delete process.env.UPLOAD_SWEEPER;
      } else {
        process.env.UPLOAD_SWEEPER = previousFlag;
      }
      vi.useRealTimers();
    }
  });

  it('runs one timer and keeps going after a cycle error, then stops on shutdown', async () => {
    vi.useFakeTimers();
    const previousNode = process.env.NODE_ENV;
    const previousFlag = process.env.UPLOAD_SWEEPER;
    process.env.NODE_ENV = 'development';
    delete process.env.UPLOAD_SWEEPER;
    const sweeper = sweeperWith({ isEnabled: () => true });
    try {
      const sweep = vi
        .spyOn(sweeper, 'sweep')
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValue(0);
      sweeper.onModuleInit();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
      expect(sweep).toHaveBeenCalledTimes(2);
      sweeper.onModuleDestroy();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS * 2);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      sweeper.onModuleDestroy();
      process.env.NODE_ENV = previousNode;
      if (previousFlag === undefined) {
        delete process.env.UPLOAD_SWEEPER;
      } else {
        process.env.UPLOAD_SWEEPER = previousFlag;
      }
      vi.useRealTimers();
    }
  });

  it('does not release an expired reservation when the object is uncertain or appears after abort', async () => {
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const now = new Date('2026-06-01T12:00:00.000Z');
    const snapshot = {
      sessionId,
      status: 'OPEN',
      expiresAt: new Date(now.getTime() - 60 * 60 * 1000),
      uploadId: 'create-id',
      storageKey: 'videos/11111111-1111-4111-8111-111111111111/original/22222222-2222-4222-8222-222222222222',
    };
    const expireOpen = vi.fn();
    const inspectObject = vi.fn().mockResolvedValue({ type: 'uncertain' });
    const abortMultipartUpload = vi.fn();
    const sweeper = new UploadSweeperService(
      {
        videoUploadSession: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: sessionId }])
            .mockResolvedValueOnce([]),
        },
      } as never,
      { loadSnapshot: vi.fn().mockResolvedValue(snapshot), expireOpen } as never,
      { inspectObject } as never,
      { isEnabled: () => true, abortMultipartUpload } as never,
    );
    await expect(sweeper.sweep(now)).resolves.toBe(1);
    expect(abortMultipartUpload).not.toHaveBeenCalled();
    expect(expireOpen).not.toHaveBeenCalled();

    inspectObject
      .mockReset()
      .mockResolvedValueOnce({ type: 'absent' })
      .mockResolvedValueOnce({ type: 'uncertain' });
    abortMultipartUpload.mockResolvedValue({ outcome: 'ABORTED' });
    const late = new UploadSweeperService(
      {
        videoUploadSession: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: sessionId }])
            .mockResolvedValueOnce([]),
        },
      } as never,
      {
        loadSnapshot: vi.fn().mockResolvedValue(snapshot),
        expireOpen,
        claimOpenForRecovery: vi.fn(),
      } as never,
      { inspectObject, finishComplete: vi.fn() } as never,
      { isEnabled: () => true, abortMultipartUpload } as never,
    );
    await expect(late.sweep(now)).resolves.toBe(1);
    expect(abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(expireOpen).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function sweeperWith(storage: { isEnabled: () => boolean }): UploadSweeperService {
  return new UploadSweeperService(
    { videoUploadSession: { findMany: vi.fn() } } as never,
    {} as never,
    {} as never,
    storage as never,
  );
}
