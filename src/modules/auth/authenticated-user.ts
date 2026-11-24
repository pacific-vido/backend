import { GlobalRole } from '../../generated/prisma/client.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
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
