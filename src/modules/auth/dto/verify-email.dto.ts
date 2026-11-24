import { IsString, MaxLength } from 'class-validator';

const VERIFY_TOKEN_MAX_LENGTH = 2048;

export class VerifyEmailDto {
  @IsString()
  @MaxLength(VERIFY_TOKEN_MAX_LENGTH)
  token: string;
}
