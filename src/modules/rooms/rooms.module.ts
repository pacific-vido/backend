import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { EmailModule } from '../email/email.module.js';
import { RoomInvitationsController } from './room-invitations.controller.js';
import { RoomMembersController } from './room-members.controller.js';
import { RoomsController } from './rooms.controller.js';
import { RoomsService } from './rooms.service.js';
import { InvitationRateLimitService } from './services/invitation-rate-limit.service.js';
import { InvitationTokenService } from './services/invitation-token.service.js';
import { RoomAccessService } from './services/room-access.service.js';
import { RoomInvitationsService } from './services/room-invitations.service.js';
import { RoomMembersService } from './services/room-members.service.js';

@Module({
  imports: [AuthModule, EmailModule],
  controllers: [
    RoomsController,
    RoomMembersController,
    RoomInvitationsController,
  ],
  providers: [
    RoomsService,
    RoomAccessService,
    RoomMembersService,
    RoomInvitationsService,
    InvitationTokenService,
    InvitationRateLimitService,
  ],
  exports: [RoomAccessService],
})
export class RoomsModule {}
