import { IsIn, IsString } from 'class-validator';
import { INVITABLE_ROOM_ROLES } from '../policies/room-membership.policy.js';

export class UpdateMemberRoleDto {
  @IsString()
  @IsIn(INVITABLE_ROOM_ROLES)
  role: (typeof INVITABLE_ROOM_ROLES)[number];
}
