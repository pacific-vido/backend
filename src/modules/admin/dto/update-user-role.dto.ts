import { IsEnum } from 'class-validator';
import { GlobalRole } from '../../../generated/prisma/client.js';

export class UpdateUserRoleDto {
  @IsEnum(GlobalRole)
  globalRole: GlobalRole;
}
