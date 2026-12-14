import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { ListVideosQueryDto } from './dto/list-videos-query.dto.js';
import { VideosService } from './videos.service.js';
import type { VideoListResponse } from './videos.service.js';

@Controller('videos')
@UseGuards(JwtAuthGuard)
export class VideosController {
  constructor(private readonly videos: VideosService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query() query: ListVideosQueryDto,
  ): Promise<VideoListResponse> {
    return this.videos.list(actor.id, query);
  }
}
