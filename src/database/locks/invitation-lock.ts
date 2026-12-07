import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Locks one invitation row until the end of the current transaction.
 *
 * Call this only after the acting user row and the room row are locked.
 * Accept and revoke of the same invitation share this key. Pending rows for
 * one room and email are locked separately, still after the room row, so two
 * creates of that pair cannot both insert.
 */
export async function lockInvitationRow(
  tx: Prisma.TransactionClient,
  invitationId: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:invitation
    SELECT id
    FROM room_invitations
    WHERE id = CAST(${invitationId} AS uuid)
    FOR UPDATE
  `;
}

export async function lockPendingRoomInvitations(
  tx: Prisma.TransactionClient,
  roomId: string,
  email: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:invitation
    SELECT id
    FROM room_invitations
    WHERE room_id = CAST(${roomId} AS uuid)
      AND email = ${email}
      AND status = 'PENDING'
    FOR UPDATE
  `;
}
