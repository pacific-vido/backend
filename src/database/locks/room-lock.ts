import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Locks one `rooms` row until the end of the current transaction.
 *
 * Lock order for room writes, including later invitations and membership:
 * 1. Ordinary room writes do not take the global admin advisory lock.
 * 2. Lock the acting user with `lockUserRow`.
 * 3. Lock this room row.
 * 4. Lock any other user rows only after those two, in sorted id order.
 *
 * Never lock the room and then the acting user. Never lock every room.
 * A missing row locks nothing in PostgreSQL. Callers re-read after this
 * and treat a missing room as not found.
 *
 * A request that already passed `JwtAuthGuard` is not cancelled when its
 * refresh row is revoked mid-flight. The write re-checks `disabled_at`
 * after the user lock. It does not claim a stronger session guarantee.
 */
export async function lockRoomRow(
  tx: Prisma.TransactionClient,
  roomId: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:room
    SELECT id
    FROM rooms
    WHERE id = CAST(${roomId} AS uuid)
    FOR UPDATE
  `;
}
