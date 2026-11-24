import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../registration-policy.js';

const RESET_TOKEN_MAX_LENGTH = 2048;

export class ResetPasswordDto {
  @IsString()
  @MaxLength(RESET_TOKEN_MAX_LENGTH)
  token: string;

  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH)
  @MaxLength(PASSWORD_MAX_LENGTH)
  @Matches(/\S/, { message: 'newPassword must not be only spaces' })
  newPassword: string;
}
