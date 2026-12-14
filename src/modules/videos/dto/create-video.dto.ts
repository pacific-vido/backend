import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import {
  VIDEO_DESCRIPTION_MAX,
  VIDEO_TITLE_MAX,
} from '../policies/video-access.policy.js';
import { CLIENT_VIDEO_MIME_TYPES } from '../upload-timing.js';

function trimToString({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

function sizeToString({ value }: TransformFnParams): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  return value;
}

export class CreateVideoDto {
  @Transform(trimToString)
  @IsString()
  @MinLength(1)
  @MaxLength(VIDEO_TITLE_MAX)
  title!: string;

  @Transform(trimToString)
  @IsOptional()
  @IsString()
  @MaxLength(VIDEO_DESCRIPTION_MAX)
  description?: string;

  @Transform(sizeToString)
  @IsString()
  @Matches(/^[1-9]\d{0,10}$/)
  declaredByteSize!: string;

  @IsIn(CLIENT_VIDEO_MIME_TYPES)
  mimeType!: string;

  @Matches(/^[0-9a-f]{64}$/)
  fileFingerprint!: string;

  @IsOptional()
  @IsUUID()
  roomId?: string;
}
