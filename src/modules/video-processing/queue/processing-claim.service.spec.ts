import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/client.js';
import { claimNextJob } from './processing-claim.service.js';
import type { ProcessingCanaryScope } from './processing-canary.js';
import { heartbeatJob } from './processing-lease.service.js';
import type { ClaimedProcessingJob } from './processing-queue.types.js';

function capture(result: unknown): {
  db: PrismaClient;
  calls: Array<{ sql: string; values: unknown[] }>;
} {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: strings.join(' '), values });
      return result;
    },
  };
  return { db: db as unknown as PrismaClient, calls };
}

const claimed: ClaimedProcessingJob = {
  id: '6d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  videoId: '7d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  sourceFileId: '8d0b6d6e-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
  attempts: 1,
  maxAttempts: 3,
  fence: 4,
  lockedBy: 'worker-a',
  leaseUntil: new Date('2026-12-14T12:01:00.000Z'),
  permanent: false,
  lastErrorCode: null,
};

describe('processing claim SQL', () => {
  it('claims one due pending job in a single locked update', async () => {
    const captured = capture([]);
    await expect(claimNextJob(captured.db, 'worker-a', 60)).resolves.toBeNull();
    expect(captured.calls).toHaveLength(1);
    const sql = captured.calls[0]?.sql ?? '';
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain("'PENDING'");
    expect(sql).toContain('run_after <= clock_timestamp()');
    expect(sql).toContain('attempts < max_attempts');
    expect(sql).toContain('ORDER BY run_after ASC, id ASC');
    expect(sql).toContain('attempts = job.attempts + 1');
    expect(sql).toContain('fence = job.fence + 1');
    expect(sql).toContain('clock_timestamp()');
    expect(sql).not.toContain('FROM users');
    expect(sql).not.toContain('FROM videos');
    expect(sql).not.toContain('worker-a');
    expect(captured.calls[0]?.values).toEqual(['worker-a', 60]);
  });

  it('uses the existing atomic queue scheduling for explicitly authorized all scope', async () => {
    const captured = capture([]);
    await expect(claimNextJob(captured.db, 'worker-a', 60, { mode: 'all' })).resolves.toBeNull();
    expect(captured.calls).toHaveLength(1);
    expect(captured.calls[0]?.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(captured.calls[0]?.sql).not.toContain('owner_id');
  });

  it('filters a canary job before the update that changes attempts and fence', async () => {
    const captured = capture([]);
    const scope: ProcessingCanaryScope = {
      mode: 'canary',
      userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      videoId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      jobId: null,
    };
    await expect(claimNextJob(captured.db, 'worker-a', 60, scope)).resolves.toBeNull();
    const sql = captured.calls[0]?.sql ?? '';
    const updateAt = sql.indexOf('UPDATE video_processing_jobs');
    const ownerAt = sql.indexOf('video.owner_id');
    expect(ownerAt).toBeGreaterThan(-1);
    expect(updateAt).toBeGreaterThan(ownerAt);
    expect(sql).toContain('FOR UPDATE OF job SKIP LOCKED');
    expect(sql).not.toContain('prod-secret');
    expect(captured.calls[0]?.values).toContain(scope.userId);
    expect(captured.calls[0]?.values).toContain(scope.videoId);
  });

  it('rejects a worker id that could carry a credential', async () => {
    const captured = capture([]);
    await expect(
      claimNextJob(captured.db, 'postgres://user:secret@localhost/db', 60),
    ).rejects.toThrow(/WORKER_ID_INVALID/);
    expect(captured.calls).toHaveLength(0);
  });
});

describe('processing heartbeat SQL', () => {
  it('extends a live lease without attempts, fence, or an expired row', async () => {
    const missed = capture([]);
    await expect(heartbeatJob(missed.db, claimed, 60)).resolves.toEqual({
      ok: false,
    });
    const sql = missed.calls[0]?.sql ?? '';
    expect(sql).toContain('lease_until > clock_timestamp()');
    expect(sql).toContain('locked_by');
    expect(sql).toContain('clock_timestamp()');
    expect(sql).not.toContain('attempts =');
    expect(sql).not.toContain('fence = job.fence');
    expect(sql).not.toContain('worker-a');
    expect(missed.calls[0]?.values).toEqual([
      60,
      claimed.id,
      claimed.lockedBy,
      claimed.fence,
    ]);

    const extended = capture([
      { leaseUntil: new Date('2026-12-14T12:02:00.000Z'), attempts: 1, fence: 4 },
    ]);
    await expect(heartbeatJob(extended.db, claimed, 60)).resolves.toEqual({
      ok: true,
      leaseUntil: new Date('2026-12-14T12:02:00.000Z'),
      attempts: 1,
      fence: 4,
    });
  });

  it('treats a stale fence row as lost ownership', async () => {
    const captured = capture([
      { leaseUntil: new Date('2026-12-14T12:02:00.000Z'), attempts: 1, fence: 5 },
    ]);
    await expect(heartbeatJob(captured.db, claimed, 60)).resolves.toEqual({
      ok: false,
    });
  });
});
