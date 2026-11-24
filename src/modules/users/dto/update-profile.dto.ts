import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';
import {
  DISPLAY_NAME_MAX_LENGTH,
  DISPLAY_NAME_MIN_LENGTH,
  normalizeDisplayName,
} from '../../auth/registration-policy.js';

function trimDisplayName({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? normalizeDisplayName(value) : value;
}

export class UpdateProfileDto {
  @Transform(trimDisplayName)
  @IsString()
  @MinLength(DISPLAY_NAME_MIN_LENGTH)
  @MaxLength(DISPLAY_NAME_MAX_LENGTH)
  displayName: string;
}
