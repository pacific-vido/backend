import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { GlobalRole } from '../../generated/prisma/client.js';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { AdminUsersService } from './admin-users.service.js';
import { ListUsersQueryDto } from './dto/list-users-query.dto.js';
import { UpdateUserRoleDto } from './dto/update-user-role.dto.js';
import { UpdateUserStatusDto } from './dto/update-user-status.dto.js';
import type {
  AdminUserListResponse,
  AdminUserResponse,
} from './types/admin-user.types.js';

@Controller('admin/users')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN)
export class AdminUsersController {
  constructor(private readonly users: AdminUsersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Query() query: ListUsersQueryDto): Promise<AdminUserListResponse> {
    return this.users.list(query);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  getOne(@Param('id') id: string): Promise<AdminUserResponse> {
    return this.users.getById(id);
  }

  @Patch(':id/role')
  @Header('Cache-Control', 'no-store')
  updateRole(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateUserRoleDto,
  ): Promise<AdminUserResponse> {
    return this.users.updateRole(actor.id, id, dto.globalRole);
  }

  @Patch(':id/status')
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusDto,
  ): Promise<AdminUserResponse> {
    return this.users.updateStatus(actor.id, id, dto.disabled);
  }
}
