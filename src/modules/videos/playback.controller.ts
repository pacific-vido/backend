import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard.js';
import { PlaybackBodyDto, PlaybackQueryDto } from './dto/playback.dto.js';
import { PlaybackRateLimitService } from './playback-rate-limit.service.js';
import { PlaybackService } from './playback.service.js';
import type { PlaybackResponse } from './playback.service.js';
import { VideoCode, videoHttp, videoValidation } from './video-api.error.js';

type PlaybackRequest = Request & { user?: AuthenticatedUser };

@Controller('videos')
export class PlaybackController {
  constructor(
    private readonly playback: PlaybackService,
    private readonly rateLimit: PlaybackRateLimitService,
  ) {}

  @Post(':videoId/playback')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseGuards(OptionalJwtAuthGuard)
  issue(
    @Req() request: PlaybackRequest,
    @Param('videoId') videoId: string,
    @Body() body: PlaybackBodyDto,
    @Query() query: PlaybackQueryDto,
  ): Promise<PlaybackResponse> {
    void body;
    void query;
    if (hasUnsupportedInput(request.body) || hasUnsupportedInput(request.query)) {
      throw videoValidation('Playback request is invalid.');
    }
    const actorId = request.user?.id ?? null;
    const key =
      actorId === null ? `ip:${request.ip ?? 'unknown'}` : `user:${actorId}`;
    if (!this.rateLimit.tryConsume(key, actorId !== null, new Date())) {
      throw videoHttp(
        HttpStatus.TOO_MANY_REQUESTS,
        VideoCode.RATE_LIMITED,
        'Too many requests.',
      );
    }
    return this.playback.issueDirect(actorId, videoId);
  }
}

function hasUnsupportedInput(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return true;
  }
  return Object.keys(value).length > 0;
}
