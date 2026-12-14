import { IsOptional, Matches } from 'class-validator';

export class UploadSessionQueryDto {
  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  fileFingerprint?: string;
}
