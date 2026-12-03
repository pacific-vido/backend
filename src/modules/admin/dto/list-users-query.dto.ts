import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { GlobalRole } from '../../../generated/prisma/client.js';

export const ADMIN_USER_PAGE_DEFAULT = 1;
export const ADMIN_USER_LIMIT_DEFAULT = 20;
export const ADMIN_USER_LIMIT_MAX = 100;
export const ADMIN_USER_SEARCH_MAX = 100;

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

function toOptionalBoolean({ value }: TransformFnParams): unknown {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (value === true || value === 'true') {
    return true;
  }
  if (value === false || value === 'false') {
    return false;
  }
  return value;
}

function trimSearch({ value }: TransformFnParams): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export class ListUsersQueryDto {
  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(ADMIN_USER_LIMIT_MAX)
  limit?: number;

  @Transform(trimSearch)
  @IsOptional()
  @IsString()
  @MaxLength(ADMIN_USER_SEARCH_MAX)
  search?: string;

  @IsOptional()
  @IsEnum(GlobalRole)
  role?: GlobalRole;

  @IsOptional()
  @IsIn(['active', 'disabled'])
  status?: 'active' | 'disabled';

  @Transform(toOptionalBoolean)
  @IsOptional()
  @IsBoolean()
  emailVerified?: boolean;
}
