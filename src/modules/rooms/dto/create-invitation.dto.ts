import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsEmail, IsIn, IsString, MaxLength } from 'class-validator';
import {
  EMAIL_MAX_LENGTH,
  normalizeEmail,
} from '../../auth/registration-policy.js';
import { INVITABLE_ROOM_ROLES } from '../policies/room-membership.policy.js';

function normalizeEmailValue({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? normalizeEmail(value) : value;
}

export class CreateInvitationDto {
  @Transform(normalizeEmailValue)
  @IsString()
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email: string;

  @IsString()
  @IsIn(INVITABLE_ROOM_ROLES)
  role: (typeof INVITABLE_ROOM_ROLES)[number];
}
