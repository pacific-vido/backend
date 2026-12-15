import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HeadObjectResult } from '../../storage/storage.types.js';
import { DEV_VIDEO_BUCKET, PROD_VIDEO_BUCKET } from '../../storage/storage.constants.js';
import { ORPHAN_BATCH_LIMIT, ORPHAN_MAX_PAGES } from '../worker.constants.js';
import type { OrphanJobSource } from '../queue/orphan-job.source.js';
import {
  candidateKeys,
  nextOrphanCursor,
  orphanObjectDecision,
  resolveOrphanSweep,
  type OrphanCandidateKey,
  type OrphanJobRow,
} from './orphan-sweep.policy.js';
import { OrphanSweeperService } from './orphan-sweeper.service.js';

const VIDEO = '11111111-1111-4111-8111-111111111111';
const JOB = '22222222-2222-4222-8222-222222222222';
const OTHER_JOB = '33333333-3333-4333-8333-333333333333';
const GRACE_MS = 60_000;
const OLD = new Date('2026-01-01T00:00:00.000Z');
const NOW = new Date('2026-12-15T00:00:00.000Z');

describe('orphan reconciliation', () => {
  it('does not lock rows while the query source is read', async () => {
    const source = await readFile(
      fileURLToPath(new URL('../queue/orphan-job.source.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toContain('FOR UPDATE');
    expect(source).not.toContain('pg_advisory');
    expect(source).not.toContain('$queryRawUnsafe');
    expect(source).toContain('id >');
    expect(source).toContain('ORDER BY id ASC');
  });

  it('keeps sweep deletion off unless development pipeline confirmation is present', () => {
    expect(resolveOrphanSweep({})).toEqual({ enabled: false });
    expect(() =>
      resolveOrphanSweep({
        WORKER_ORPHAN_SWEEP: 'on',
        NODE_ENV: 'development',
        R2_BUCKET: DEV_VIDEO_BUCKET,
        WORKER_PIPELINE: 'on',
      }),
    ).toThrow(/confirmation/);
    expect(() =>
      resolveOrphanSweep({
        WORKER_ORPHAN_SWEEP: 'on',
        WORKER_ORPHAN_SWEEP_CONFIRM: 'pacificvido-orphan-sweep',
        NODE_ENV: 'production',
        R2_BUCKET: DEV_VIDEO_BUCKET,
        WORKER_PIPELINE: 'on',
      }),
    ).toThrow(/production/);
    expect(() =>
      resolveOrphanSweep({
        WORKER_ORPHAN_SWEEP: 'on',
        WORKER_ORPHAN_SWEEP_CONFIRM: 'pacificvido-orphan-sweep',
        NODE_ENV: 'development',
        R2_BUCKET: PROD_VIDEO_BUCKET,
        WORKER_PIPELINE: 'on',
      }),
    ).toThrow(/bucket/);
    expect(
      resolveOrphanSweep({
        WORKER_ORPHAN_SWEEP: 'on',
        WORKER_ORPHAN_SWEEP_CONFIRM: 'pacificvido-orphan-sweep',
        NODE_ENV: 'production',
        WORKER_DATABASE_MODE: 'remote-staging',
        WORKER_PROCESSING_QUEUE: 'on',
        WORKER_QUEUE_CONFIRM: 'pacificvido-queue',
        WORKER_PIPELINE: 'on',
        WORKER_PIPELINE_CONFIRM: 'pacificvido-pipeline',
        WORKER_STAGING_CONFIRM: 'pacificvido-remote-staging',
        WORKER_STAGING_ISOLATION_CONFIRM: 'pacificvido-staging-isolated',
        WORKER_PRODUCTION_PROCESSING: 'off',
        R2_BUCKET: DEV_VIDEO_BUCKET,
      }),
    ).toEqual({ enabled: true, graceSeconds: 7200 });
  });

  it('does not treat an original key as a derivative candidate', () => {
    const job = failedJob();
    const candidate = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    expect(
      orphanObjectDecision({
        candidate: { ...candidate, key: `videos/${VIDEO}/original/${JOB}` },
        job,
        registered: false,
        head: headFor(candidate),
        headFailed: false,
        destructive: true,
      }),
    ).toBe('original');
  });

  it('deletes one leftover rendition from a failed attempt after the grace period', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const { sweeper, storage } = harness([failedJob()], objects);
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.deleted).toBe(1);
    expect(storage.deleted).toEqual([key.key]);
    expect(storage.quotaReleases).toBe(0);
  });

  it('deletes rendition, thumbnail, and poster from the same failed attempt', async () => {
    const keys = candidateKeys(VIDEO, JOB, 1);
    const objects = new Map(keys.map((key) => [key.key, headFor(key)]));
    const { sweeper, storage } = harness([failedJob()], objects);
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.deleted).toBe(3);
    expect(storage.deleted.slice().sort()).toEqual(keys.map((key) => key.key).sort());
  });

  it('keeps an object whose fence does not match the attempt', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([
      [key.key, headFor({ ...key, fence: 9 })],
    ]);
    const { sweeper, storage } = harness([failedJob()], objects);
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.deleted).toBe(0);
    expect(storage.deleted).toEqual([]);
    expect(report.kept).toBeGreaterThan(0);
  });

  it('keeps every key while the attempt still holds a lease', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const running: OrphanJobRow = {
      ...failedJob(),
      status: 'RUNNING',
      leaseActive: true,
      finishedAt: null,
    };
    const { sweeper, storage } = harness([running], objects);
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.heads).toEqual([]);
    expect(storage.deleted).toEqual([]);
  });

  it('keeps a key that is already registered as a VideoFile', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const { sweeper, storage } = harness([failedJob()], objects, new Set([key.key]));
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.deleted).toEqual([]);
  });

  it('keeps objects when the commit result is still unknown', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const expired: OrphanJobRow = {
      ...failedJob(),
      status: 'RUNNING',
      leaseActive: false,
      finishedAt: null,
    };
    const unfinished: OrphanJobRow = { ...failedJob(), finishedAt: null };
    const first = harness([expired], objects);
    await first.sweeper.sweepOnce({ destructive: true, now: NOW });
    const second = harness([unfinished], objects);
    await second.sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(first.storage.deleted).toEqual([]);
    expect(second.storage.deleted).toEqual([]);
  });

  it('keeps an object whose metadata names a different job', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([
      [key.key, headFor({ ...key, jobId: OTHER_JOB })],
    ]);
    const { sweeper, storage } = harness([failedJob()], objects);
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.deleted).toEqual([]);
  });

  it('leaves a missing object for a later pass', async () => {
    const { sweeper, storage } = harness([failedJob()], new Map());
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.absent).toBeGreaterThan(0);
    expect(report.deleted).toBe(0);
    expect(storage.deleted).toEqual([]);
  });

  it('does not delete when R2 head fails', async () => {
    const { sweeper, storage } = harness([failedJob()], new Map(), new Set(), {
      failHead: true,
    });
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.deleted).toBe(0);
    expect(report.errors).toBeGreaterThan(0);
    expect(storage.deleted).toEqual([]);
  });

  it('deletes nothing on a second pass after the objects are gone', async () => {
    const keys = candidateKeys(VIDEO, JOB, 1);
    const objects = new Map(keys.map((key) => [key.key, headFor(key)]));
    const { sweeper, storage } = harness([failedJob()], objects);
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    storage.deleted.length = 0;
    const again = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(again.deleted).toBe(0);
    expect(storage.deleted).toEqual([]);
  });

  it('deletes an object that appears after an earlier head missed it', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>();
    const { sweeper, storage } = harness([failedJob()], objects);
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    objects.set(key.key, headFor(key));
    const later = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(later.deleted).toBe(1);
    expect(storage.deleted).toEqual([key.key]);
  });

  it('does not delete the key published by a newer attempt', async () => {
    const oldKey = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const published = candidateKeys(VIDEO, JOB, 2)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([
      [oldKey.key, headFor(oldKey)],
      [published.key, headFor(published)],
    ]);
    const publishedJob: OrphanJobRow = {
      ...failedJob(),
      status: 'SUCCEEDED',
      attempts: 2,
      fence: 2,
    };
    const { sweeper, storage } = harness([failedJob()], objects, new Set([published.key]), {
      rereadAs: publishedJob,
    });
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.deleted).toContain(oldKey.key);
    expect(storage.deleted).not.toContain(published.key);
    expect(objects.has(published.key)).toBe(true);
  });

  it('finds the same object again after a new sweeper process starts', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>();
    const first = harness([failedJob()], objects);
    await first.sweeper.sweepOnce({ destructive: true, now: NOW });
    objects.set(key.key, headFor(key));
    const restarted = harness([failedJob()], objects);
    const report = await restarted.sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.deleted).toBe(1);
  });

  it('deletes nothing when PostgreSQL cannot be read', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const { sweeper, storage } = harness([failedJob()], objects, new Set(), {
      failList: true,
    });
    const report = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(report.errors).toBe(1);
    expect(report.deleted).toBe(0);
    expect(storage.deleted).toEqual([]);
  });

  it('waits out the grace period before deleting', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const fresh: OrphanJobRow = { ...failedJob(), finishedAt: NOW };
    const { sweeper, storage } = harness([fresh], objects);
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.deleted).toEqual([]);
  });

  it('does not delete while the destructive switch is off', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const objects = new Map<string, HeadObjectResult>([[key.key, headFor(key)]]);
    const { sweeper, storage } = harness([failedJob()], objects);
    const report = await sweeper.sweepOnce({ destructive: false, now: NOW });
    expect(report.deleted).toBe(0);
    expect(storage.deleted).toEqual([]);
  });

  it('does not overlap two cycles and asks for a bounded batch', async () => {
    const source = new FakeSource([failedJob()]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    source.list = async (input) => {
      expect(input.limit).toBe(ORPHAN_BATCH_LIMIT);
      entered();
      await gate;
      return [];
    };
    const sweeper = new OrphanSweeperService(source, new FakeStorage(new Map()), {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    });
    const first = sweeper.sweepOnce({ destructive: true, now: NOW });
    await started;
    const second = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(second.overlapped).toBe(true);
    release();
    await first;
  });

  it('does not call storage while a database read is still on the stack', async () => {
    const key = candidateKeys(VIDEO, JOB, 1)[0] as OrphanCandidateKey;
    const source = new FakeSource([failedJob()]);
    const storage = new FakeStorage(new Map([[key.key, headFor(key)]]));
    storage.onHead = () => {
      expect(source.inCall).toBe(0);
    };
    const sweeper = new OrphanSweeperService(source, storage, {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    });
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(storage.deleted).toEqual([key.key]);
  });

  it('walks past the first page and then revisits older attempts', async () => {
    const rows = Array.from({ length: ORPHAN_BATCH_LIMIT + 1 }, (_, index) =>
      pageJob(index + 1),
    );
    const last = rows[ORPHAN_BATCH_LIMIT] as OrphanJobRow;
    const key = candidateKeys(last.videoId, last.id, 1)[0] as OrphanCandidateKey;
    const source = new PagingSource(rows);
    const storage = new FakeStorage(new Map([[key.key, headFor({ ...key, jobId: last.id })]]));
    const sweeper = new OrphanSweeperService(source, storage, {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    });
    const first = await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(source.calls).toEqual([null, rows[ORPHAN_BATCH_LIMIT - 1]?.id]);
    expect(first.deleted).toBe(1);
    expect(storage.deleted).toEqual([key.key]);
    source.calls.length = 0;
    await sweeper.sweepOnce({ destructive: true, now: NOW });
    expect(source.calls[0]).toBeNull();
  });

  it('stops when a full page does not advance and caps the number of pages', async () => {
    const stuck = new PagingSource([pageJob(1)]);
    let stuckCalls = 0;
    stuck.list = async () => {
      stuckCalls += 1;
      return Array.from({ length: ORPHAN_BATCH_LIMIT }, (_, index) => pageJob(index + 1));
    };
    const stuckSweeper = new OrphanSweeperService(stuck, new FakeStorage(new Map()), {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    });
    await stuckSweeper.sweepOnce({ destructive: false, now: NOW });
    expect(stuckCalls).toBe(2);

    const moving = new PagingSource([]);
    let movingCalls = 0;
    moving.list = async (input) => {
      movingCalls += 1;
      const start = movingCalls * 1000;
      expect(input.limit).toBe(ORPHAN_BATCH_LIMIT);
      return Array.from({ length: ORPHAN_BATCH_LIMIT }, (_, index) => pageJob(start + index));
    };
    const movingSweeper = new OrphanSweeperService(moving, new FakeStorage(new Map()), {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    });
    await movingSweeper.sweepOnce({ destructive: false, now: NOW });
    expect(movingCalls).toBe(ORPHAN_MAX_PAGES);
    expect(nextOrphanCursor(null, [], ORPHAN_BATCH_LIMIT)).toBeNull();
  });
});

function pageJob(index: number): OrphanJobRow {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  return {
    ...failedJob(),
    id,
    videoId: VIDEO,
  };
}

class PagingSource implements OrphanJobSource {
  readonly calls: Array<string | null> = [];
  list: OrphanJobSource['list'];

  constructor(private readonly rows: OrphanJobRow[]) {
    this.list = async (input) => {
      this.calls.push(input.afterId);
      const sorted = [...this.rows].sort((left, right) => (left.id < right.id ? -1 : 1));
      const filtered =
        input.afterId === null ? sorted : sorted.filter((row) => row.id > (input.afterId as string));
      return filtered.slice(0, input.limit);
    };
  }

  async reread(id: string): Promise<OrphanJobRow | null> {
    return this.rows.find((row) => row.id === id) ?? pageJob(1);
  }

  async registeredKeys(): Promise<Set<string>> {
    return new Set();
  }
}

function failedJob(): OrphanJobRow {
  return {
    id: JOB,
    videoId: VIDEO,
    attempts: 1,
    fence: 1,
    status: 'FAILED',
    leaseActive: false,
    finishedAt: OLD,
    updatedAt: OLD,
  };
}

function headFor(candidate: {
  key?: string;
  attempt: number;
  fence: number;
  jobId?: string;
  mimeType?: string;
}): HeadObjectResult {
  const mimeType =
    candidate.mimeType ??
    (candidate.key?.includes('/renditions/') ? 'video/mp4' : 'image/webp');
  return {
    exists: true,
    byteSize: 32,
    mimeType,
    etag: 'etag',
    lastModified: OLD,
    sessionId: null,
    derivative: {
      jobId: candidate.jobId ?? JOB,
      attempt: candidate.attempt,
      fence: candidate.fence,
    },
  };
}

function harness(
  rows: OrphanJobRow[],
  objects: Map<string, HeadObjectResult>,
  registered = new Set<string>(),
  faults: { failList?: boolean; failHead?: boolean; rereadAs?: OrphanJobRow } = {},
): { sweeper: OrphanSweeperService; storage: FakeStorage } {
  const source = new FakeSource(rows, registered, faults.failList === true, faults.rereadAs);
  const storage = new FakeStorage(objects, faults.failHead === true);
  return {
    sweeper: new OrphanSweeperService(source, storage, {
      bucket: DEV_VIDEO_BUCKET,
      graceMs: GRACE_MS,
    }),
    storage,
  };
}

class FakeSource implements OrphanJobSource {
  inCall = 0;
  list: OrphanJobSource['list'];

  constructor(
    private readonly rows: OrphanJobRow[],
    private readonly registered = new Set<string>(),
    private readonly failList = false,
    private readonly rereadAs?: OrphanJobRow,
  ) {
    this.list = async () => {
      this.inCall += 1;
      try {
        if (this.failList) {
          throw new Error('db down');
        }
        return this.rows;
      } finally {
        this.inCall -= 1;
      }
    };
  }

  async reread(id: string): Promise<OrphanJobRow | null> {
    this.inCall += 1;
    try {
      return this.rereadAs ?? this.rows.find((row) => row.id === id) ?? null;
    } finally {
      this.inCall -= 1;
    }
  }

  async registeredKeys(keys: readonly string[]): Promise<Set<string>> {
    this.inCall += 1;
    try {
      return new Set(keys.filter((key) => this.registered.has(key)));
    } finally {
      this.inCall -= 1;
    }
  }
}

class FakeStorage {
  readonly deleted: string[] = [];
  readonly heads: string[] = [];
  quotaReleases = 0;
  onHead: () => void = () => undefined;

  constructor(
    private readonly objects: Map<string, HeadObjectResult>,
    private readonly failHead = false,
  ) {}

  async headObject(input: { storageKey: string }): Promise<HeadObjectResult> {
    this.onHead();
    this.heads.push(input.storageKey);
    if (this.failHead) {
      throw new Error('r2 down');
    }
    return this.objects.get(input.storageKey) ?? { exists: false };
  }

  async deleteObject(input: { storageKey: string }): Promise<{ deleted: true }> {
    this.deleted.push(input.storageKey);
    this.objects.delete(input.storageKey);
    return { deleted: true };
  }
}
