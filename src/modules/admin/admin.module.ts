import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersService } from './admin-users.service.js';
import { BootstrapSuperAdminService } from './bootstrap-super-admin.service.js';

@Module({
  imports: [AuthModule],
  controllers: [AdminUsersController],
  providers: [AdminUsersService, BootstrapSuperAdminService],
  exports: [BootstrapSuperAdminService],
})
export class AdminModule {}
