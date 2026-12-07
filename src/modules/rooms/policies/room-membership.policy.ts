import { UnauthorizedException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';

export const ROOM_MEMBER_NOT_FOUND_MESSAGE = 'Room member not found.';

export const OWNER_CANNOT_BE_REMOVED_MESSAGE =
  'The room owner cannot be removed.';

export const OWNER_CANNOT_LEAVE_MESSAGE =
  'The room owner cannot leave the room.';

export const OWNER_ROLE_CANNOT_CHANGE_MESSAGE =
  'The room owner role cannot be changed.';

export const INVITATION_INVALID_MESSAGE =
  'Invitation is invalid or has expired.';

export const INVITATION_NOT_FOUND_MESSAGE = 'Invitation not found.';

export const INVITATION_EXISTS_MESSAGE =
  'An active invitation already exists for this email.';

export const INVITATION_OWNER_MESSAGE = 'The room owner cannot be invited.';

export const INVITATION_MEMBER_MESSAGE =
  'This person is already a member of the room.';

export const INVITATION_EMAIL_FAILED_MESSAGE =
  'Invitation email could not be sent.';

export const INVITATION_RATE_LIMIT_MESSAGE =
  'Too many invitation requests. Please try again later.';

export const MEMBER_ROLE_INVALID_MESSAGE = 'role is invalid';

export const INVITABLE_ROOM_ROLES = ['EDITOR', 'VIEWER'] as const;

export type InvitableRoomRole = (typeof INVITABLE_ROOM_ROLES)[number];

export function isInvitableRoomRole(value: string): value is InvitableRoomRole {
  return (INVITABLE_ROOM_ROLES as readonly string[]).includes(value);
}

/**
 * Re-reads the acting account after its row lock. A disabled or missing
 * account cannot change membership or invitations. Matches the room write check.
 */
export async function assertActorEnabled(
  tx: Prisma.TransactionClient,
  actorId: string,
): Promise<void> {
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: { id: true, disabledAt: true },
  });
  if (!actor || actor.disabledAt !== null) {
    throw new UnauthorizedException();
  }
}
