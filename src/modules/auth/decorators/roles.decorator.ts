import { SetMetadata } from '@nestjs/common';
import type { GlobalRole } from '../../../generated/prisma/client.js';

export const ROLES_KEY = 'roles';

/**
 * Allows the listed global roles. There is no implicit hierarchy:
 * `SUPER_ADMIN` is not included unless it is named.
 */
export const Roles = (...roles: GlobalRole[]) => SetMetadata(ROLES_KEY, roles);
