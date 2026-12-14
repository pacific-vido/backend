import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { UploadLifecycleService } from './upload-lifecycle.service.js';
import { UploadRateLimitService } from './upload-rate-limit.service.js';
import { UploadReconciliationService } from './upload-reconciliation.service.js';
import { UploadSessionsService } from './upload-sessions.service.js';
import { UploadSweeperService } from './upload-sweeper.service.js';
import { UploadsController } from './uploads.controller.js';
import { VideosController } from './videos.controller.js';
import { VideosService } from './videos.service.js';

@Module({
  imports: [AuthModule, StorageModule],
  controllers: [VideosController, UploadsController],
  providers: [
    VideosService,
    UploadLifecycleService,
    UploadReconciliationService,
    UploadSessionsService,
    UploadSweeperService,
    UploadRateLimitService,
  ],
})
export class VideosModule {}
