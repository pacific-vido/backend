import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto.js';
import { RoomMembersService } from './services/room-members.service.js';
import type {
  RoomMemberListResponse,
  RoomMemberResponse,
} from './types/room-member.types.js';

@Controller('rooms')
@UseGuards(JwtAuthGuard)
export class RoomMembersController {
  constructor(private readonly members: RoomMembersService) {}

  @Get(':id/members')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<RoomMemberListResponse> {
    return this.members.list(actor.id, id);
  }

  @Patch(':id/members/:userId')
  @Header('Cache-Control', 'no-store')
  updateRole(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() dto: UpdateMemberRoleDto,
  ): Promise<RoomMemberResponse> {
    return this.members.updateRole(actor.id, id, userId, dto.role);
  }

  @Delete(':id/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  remove(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ): Promise<void> {
    return this.members.remove(actor.id, id, userId);
  }

  @Post(':id/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  leave(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<void> {
    return this.members.leave(actor.id, id);
  }
}
