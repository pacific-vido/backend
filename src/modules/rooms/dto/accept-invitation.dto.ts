import { IsString, Matches } from 'class-validator';

const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class AcceptInvitationDto {
  @IsString()
  @Matches(INVITATION_TOKEN_PATTERN)
  token: string;
}
