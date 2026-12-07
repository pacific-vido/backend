import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { AcceptInvitationDto } from './dto/accept-invitation.dto.js';
import { CreateInvitationDto } from './dto/create-invitation.dto.js';
import { RoomInvitationsService } from './services/room-invitations.service.js';
import type {
  RoomInvitationListResponse,
  RoomInvitationResponse,
} from './types/room-invitation.types.js';
import type { RoomResponse } from './types/room.types.js';

@Controller('rooms')
@UseGuards(JwtAuthGuard)
export class RoomInvitationsController {
  constructor(private readonly invitations: RoomInvitationsService) {}

  @Post('invitations/accept')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  accept(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: AcceptInvitationDto,
  ): Promise<RoomResponse> {
    return this.invitations.accept(actor.id, dto.token);
  }

  @Get(':id/invitations')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
  ): Promise<RoomInvitationListResponse> {
    return this.invitations.list(actor.id, id);
  }

  @Post(':id/invitations')
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  create(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CreateInvitationDto,
  ): Promise<RoomInvitationResponse> {
    return this.invitations.create(actor.id, id, {
      email: dto.email,
      role: dto.role,
    });
  }

  @Delete(':id/invitations/:invitationId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'no-store')
  revoke(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Param('invitationId') invitationId: string,
  ): Promise<void> {
    return this.invitations.revoke(actor.id, id, invitationId);
  }
}
