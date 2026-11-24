import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsEmail, IsString, MaxLength } from 'class-validator';
import { EMAIL_MAX_LENGTH, normalizeEmail } from '../registration-policy.js';

function normalizeEmailValue({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? normalizeEmail(value) : value;
}

export class ResendVerificationDto {
  @Transform(normalizeEmailValue)
  @IsString()
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email: string;
}
