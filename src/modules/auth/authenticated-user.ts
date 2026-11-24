import { GlobalRole } from '../../generated/prisma/client.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
}

/** Public account fields shared by GET /api/auth/me and PATCH /api/users/me. */
export interface PublicUserProfile {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
  avatar: null;
}

export function toPublicUserProfile(user: {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
}): PublicUserProfile {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    globalRole: user.globalRole,
    emailVerified: user.emailVerified,
    avatar: null,
  };
}

export function toGlobalRole(value: string): GlobalRole | undefined {
  if (
    value === GlobalRole.USER ||
    value === GlobalRole.MODERATOR ||
    value === GlobalRole.SUPER_ADMIN
  ) {
    return value;
  }
  return undefined;
}
