import { GlobalRole } from '../../../generated/prisma/client.js';

export const LAST_ACTIVE_SUPER_ADMIN_CODE = 'LAST_ACTIVE_SUPER_ADMIN';
export const LAST_ACTIVE_SUPER_ADMIN_MESSAGE =
  'At least one active super administrator must remain';

export const SUPER_ADMIN_TARGET_NOT_ELIGIBLE_CODE =
  'SUPER_ADMIN_TARGET_NOT_ELIGIBLE';
export const SUPER_ADMIN_TARGET_NOT_ELIGIBLE_MESSAGE =
  'Only an enabled user with a verified email can become a super administrator';

export interface AccountAccessState {
  globalRole: string;
  disabledAt: Date | null;
  emailVerifiedAt: Date | null;
}

/** A super administrator who can still perform global administration. */
export function isActiveSuperAdmin(user: AccountAccessState): boolean {
  return (
    user.globalRole === GlobalRole.SUPER_ADMIN &&
    user.disabledAt === null &&
    user.emailVerifiedAt !== null
  );
}

export function canBecomeSuperAdmin(user: {
  disabledAt: Date | null;
  emailVerifiedAt: Date | null;
}): boolean {
  return user.disabledAt === null && user.emailVerifiedAt !== null;
}
