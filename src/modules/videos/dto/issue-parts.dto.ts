import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class IssuePartsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(128)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(10_000, { each: true })
  partNumbers!: number[];

  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  fileFingerprint?: string;
}
