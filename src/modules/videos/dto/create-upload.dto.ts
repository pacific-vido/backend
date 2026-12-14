import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsIn, IsString, Matches } from 'class-validator';
import { CLIENT_VIDEO_MIME_TYPES } from '../upload-timing.js';

function sizeToString({ value }: TransformFnParams): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  return value;
}

export class CreateUploadDto {
  @Transform(sizeToString)
  @IsString()
  @Matches(/^[1-9]\d{0,10}$/)
  declaredByteSize!: string;

  @IsIn(CLIENT_VIDEO_MIME_TYPES)
  mimeType!: string;

  @Matches(/^[0-9a-f]{64}$/)
  fileFingerprint!: string;
}
