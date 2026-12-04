import { Transform } from 'class-transformer';
import type { TransformFnParams } from 'class-transformer';
import { IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import {
  ROOM_DESCRIPTION_MAX,
  ROOM_TITLE_MAX,
  ROOM_TITLE_MIN,
} from '../policies/room-access.policy.js';

function trimToString({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

export class UpdateRoomDto {
  @Transform(trimToString)
  @ValidateIf(
    (dto: UpdateRoomDto) =>
      dto.title !== undefined || dto.description === undefined,
  )
  @IsString()
  @MinLength(ROOM_TITLE_MIN)
  @MaxLength(ROOM_TITLE_MAX)
  title?: string;

  @Transform(trimToString)
  @ValidateIf(
    (dto: UpdateRoomDto) =>
      dto.description !== undefined || dto.title === undefined,
  )
  @IsString()
  @MaxLength(ROOM_DESCRIPTION_MAX)
  description?: string;
}
