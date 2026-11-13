import { Controller, Get } from '@nestjs/common';
import { HealthService } from './health.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  getHealth(): { status: 'ok' } {
    return this.healthService.getLiveness();
  }

  @Get('db')
  getDatabaseHealth(): Promise<{ status: 'ok'; database: 'up' }> {
    return this.healthService.getDatabaseHealth();
  }
}
