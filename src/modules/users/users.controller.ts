import { Body, Controller, Patch, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type {
  AuthenticatedUser,
  PublicUserProfile,
} from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';
import { UsersService } from './users.service.js';

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Patch('me')
  @UseGuards(JwtAuthGuard)
  updateMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PublicUserProfile> {
    response.setHeader('Cache-Control', 'no-store');
    return this.users.updateDisplayName(user.id, dto.displayName);
  }
}
