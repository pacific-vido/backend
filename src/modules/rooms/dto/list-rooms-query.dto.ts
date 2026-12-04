import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ROOM_LIST_SCOPES, type RoomListScope } from '../types/room.types.js';

export const ROOM_PAGE_DEFAULT = 1;
export const ROOM_LIMIT_DEFAULT = 20;
export const ROOM_LIMIT_MAX = 100;
export const ROOM_SEARCH_MAX = 100;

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

function trimSearch({ value }: TransformFnParams): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export class ListRoomsQueryDto {
  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @Transform(toOptionalInteger)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(ROOM_LIMIT_MAX)
  limit?: number;

  @Transform(trimSearch)
  @IsOptional()
  @IsString()
  @MaxLength(ROOM_SEARCH_MAX)
  search?: string;

  @IsOptional()
  @IsIn(ROOM_LIST_SCOPES)
  scope?: RoomListScope;
}
