import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import {
  IsEmail,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  DISPLAY_NAME_MAX_LENGTH,
  DISPLAY_NAME_MIN_LENGTH,
  EMAIL_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  normalizeDisplayName,
  normalizeEmail,
} from '../registration-policy.js';

function trimString({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? normalizeDisplayName(value) : value;
}

function normalizeEmailValue({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? normalizeEmail(value) : value;
}

@ValidatorConstraint({ name: 'passwordDiffersFromEmail', async: false })
class PasswordDiffersFromEmailConstraint implements ValidatorConstraintInterface {
  validate(password: unknown, args: ValidationArguments): boolean {
    if (typeof password !== 'string') {
      return false;
    }
    const email = (args.object as { email?: unknown }).email;
    if (typeof email !== 'string') {
      return true;
    }
    return password.toLowerCase() !== email.toLowerCase();
  }

  defaultMessage(): string {
    return 'password must not match email';
  }
}

export class RegisterDto {
  @Transform(trimString)
  @IsString()
  @MinLength(DISPLAY_NAME_MIN_LENGTH)
  @MaxLength(DISPLAY_NAME_MAX_LENGTH)
  displayName: string;

  @Transform(normalizeEmailValue)
  @IsString()
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email: string;

  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  @Matches(/\S/, { message: 'password must not be only spaces' })
  @Validate(PasswordDiffersFromEmailConstraint)
  password: string;
}
