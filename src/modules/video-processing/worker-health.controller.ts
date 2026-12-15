import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { WorkerHealthService } from './worker-health.service.js';

@Controller()
export class WorkerHealthController {
  constructor(private readonly health: WorkerHealthService) {}

  @Get('live')
  live(): { live: true } {
    return this.health.liveness();
  }

  @Get('ready')
  async ready(
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ infrastructureReady: boolean; processingReady: boolean }> {
    const report = await this.health.readiness();
    if (!report.infrastructureReady || !report.processingReady) {
      response.status(503);
    }
    return {
      infrastructureReady: report.infrastructureReady,
      processingReady: report.processingReady,
    };
  }
}
