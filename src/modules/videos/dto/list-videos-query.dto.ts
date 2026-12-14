import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { VIDEO_PROCESSING_STATUSES } from '../domain/limits.js';

export const VIDEO_PAGE_DEFAULT = 1;
export const VIDEO_LIMIT_DEFAULT = 20;
export const VIDEO_LIMIT_MAX = 100;

function toOptionalInteger({ value }: TransformFnParams): unknown {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return value;
}

export class ListVideosQueryDto {
  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(VIDEO_LIMIT_MAX)
  limit?: number;

  @IsOptional()
  @IsIn(VIDEO_PROCESSING_STATUSES)
  processingStatus?: (typeof VIDEO_PROCESSING_STATUSES)[number];
}
