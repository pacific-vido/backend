import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class CompletePartDto {
  @IsInt()
  @Min(1)
  @Max(10_000)
  partNumber!: number;

  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  etag!: string;
}

export class CompleteUploadDto {
  @IsArray()
  @ArrayMaxSize(10_000)
  @ValidateNested({ each: true })
  @Type(() => CompletePartDto)
  parts!: CompletePartDto[];

  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  fileFingerprint?: string;
}
