import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Locks one videos row until the end of the current transaction.
 *
 * Lock order for every upload write and for the future processing worker:
 * 1. Do not take the global administrator advisory lock.
 * 2. Lock the video owner with `lockUserRow`.
 * 3. Lock the room only when the transaction writes that room or `room_videos`,
 *    and only after the user. Do not lock every room.
 * 4. Lock this video row.
 * 5. Lock the upload session, then the processing job if both are needed.
 *
 * Never lock the video before the user, the room before the user, or the job
 * before the video. A `SKIP LOCKED` read may lock only a job row, and that
 * transaction must not then lock a user, room, or video. Do not hold any of
 * these locks across an R2 or FFmpeg call.
 */
export async function lockVideoRow(
  tx: Prisma.TransactionClient,
  videoId: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:video
    SELECT id
    FROM videos
    WHERE id = CAST(${videoId} AS uuid)
    FOR UPDATE
  `;
}

/**
 * Locks one upload session row until the end of the current transaction.
 * Callers lock the user and the video before this row.
 */
export async function lockUploadSessionRow(
  tx: Prisma.TransactionClient,
  sessionId: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:upload-session
    SELECT id
    FROM video_upload_sessions
    WHERE id = CAST(${sessionId} AS uuid)
    FOR UPDATE
  `;
}
