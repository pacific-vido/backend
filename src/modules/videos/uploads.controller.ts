import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { AuthenticatedUser } from '../auth/authenticated-user.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { CompleteUploadDto } from './dto/complete-upload.dto.js';
import { CreateUploadDto } from './dto/create-upload.dto.js';
import { CreateVideoDto } from './dto/create-video.dto.js';
import { IssuePartsDto } from './dto/issue-parts.dto.js';
import { UploadSessionQueryDto } from './dto/upload-session-query.dto.js';
import { UploadSessionsService } from './upload-sessions.service.js';
import type { CreatedUpload } from './upload-sessions.service.js';
import type {
  UploadPartUrl,
  UploadSessionBody,
  UploadTerminalBody,
} from './upload-snapshot.js';

@Controller('videos')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly uploads: UploadSessionsService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  async create(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: CreateVideoDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreatedUpload['body']> {
    const created = await this.uploads.createVideo(actor.id, dto, idempotencyKey);
    response.status(created.statusCode);
    return created.body;
  }

  @Post(':videoId/uploads')
  @Header('Cache-Control', 'no-store')
  async createUpload(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('videoId') videoId: string,
    @Body() dto: CreateUploadDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreatedUpload['body']> {
    const created = await this.uploads.createUpload(
      actor.id,
      videoId,
      dto,
      idempotencyKey,
    );
    response.status(created.statusCode);
    return created.body;
  }

  @Get(':videoId/uploads/:sessionId')
  @Header('Cache-Control', 'no-store')
  getSession(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
    @Query() query: UploadSessionQueryDto,
  ): Promise<UploadSessionBody> {
    return this.uploads.getSession(
      actor.id,
      videoId,
      sessionId,
      query.fileFingerprint,
    );
  }

  @Post(':videoId/uploads/:sessionId/parts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  issueParts(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
    @Body() dto: IssuePartsDto,
  ): Promise<{ parts: UploadPartUrl[] }> {
    return this.uploads.issueParts(
      actor.id,
      videoId,
      sessionId,
      dto.partNumbers,
      dto.fileFingerprint,
    );
  }

  @Post(':videoId/uploads/:sessionId/complete')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  complete(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<UploadTerminalBody> {
    return this.uploads.complete(
      actor.id,
      videoId,
      sessionId,
      dto.parts,
      dto.fileFingerprint,
    );
  }

  @Post(':videoId/uploads/:sessionId/abort')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  abort(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
  ): Promise<UploadTerminalBody> {
    return this.uploads.abort(actor.id, videoId, sessionId);
  }
}
