import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { VideoFileKind } from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isUuid } from '../auth/auth-ids.js';
import { PLAYBACK_URL_TTL_SECONDS } from '../storage/storage.constants.js';
import {
  StorageErrorCode,
  isStorageError,
} from '../storage/storage.errors.js';
import { StorageService } from '../storage/storage.service.js';
import { selectPublishedPlaybackFiles } from './domain/playback-files.js';
import { decideDirectPlayback } from './policies/direct-can-view.js';
import {
  VideoCode,
  videoHttp,
  videoNotFound,
  videoValidation,
} from './video-api.error.js';

export interface PlaybackResponse {
  renditionUrl: string;
  thumbnailUrl: string;
  posterUrl: string;
  expiresAt: string;
}

@Injectable()
export class PlaybackService {
  private readonly logger = new Logger(PlaybackService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async issueDirect(
    actorId: string | null,
    videoId: string,
  ): Promise<PlaybackResponse> {
    if (!isUuid(videoId)) {
      throw videoValidation('Video id is invalid.');
    }
    if (actorId !== null && !isUuid(actorId)) {
      throw videoHttp(
        HttpStatus.UNAUTHORIZED,
        VideoCode.UNAUTHENTICATED,
        'Authentication is required.',
      );
    }

    const video = await this.prisma.video.findUnique({
      where: { id: videoId },
      select: {
        id: true,
        ownerId: true,
        deletedAt: true,
        moderationStatus: true,
        processingStatus: true,
        visibility: true,
      },
    });
    if (video === null) {
      throw videoNotFound();
    }

    const roomGrant =
      actorId !== null &&
      actorId !== video.ownerId &&
      video.visibility === 'PRIVATE' &&
      video.deletedAt === null &&
      video.moderationStatus !== 'PLAYBACK_BLOCKED' &&
      video.processingStatus === 'READY'
        ? await this.hasDirectRoomGrant(actorId, video.id)
        : false;

    const decision = decideDirectPlayback({
      actorId,
      video: {
        ownerId: video.ownerId,
        deletedAt: video.deletedAt,
        moderationStatus: video.moderationStatus,
        processingStatus: video.processingStatus,
        visibility: video.visibility,
      },
      roomGrant,
    });
    if (decision === 'deny') {
      throw videoNotFound();
    }
    if (decision === 'not_ready') {
      throw videoHttp(
        HttpStatus.CONFLICT,
        VideoCode.NOT_READY,
        'Video is not ready.',
      );
    }

    return this.signPublished(video.id);
  }

  private async hasDirectRoomGrant(
    actorId: string,
    videoId: string,
  ): Promise<boolean> {
    const placements = await this.prisma.roomVideo.findMany({
      where: { videoId },
      select: {
        roomId: true,
        room: {
          select: {
            ownerId: true,
            members: {
              where: { userId: actorId },
              select: { userId: true },
              take: 1,
            },
          },
        },
      },
    });
    if (placements.length === 0) {
      return false;
    }
    const restrictions = await this.prisma.roomVideoRestriction.findMany({
      where: { videoId, userId: actorId },
      select: { roomId: true },
    });
    const restricted = new Set(restrictions.map((row) => row.roomId));
    return placements.some((placement) => {
      if (placement.room.ownerId === actorId) {
        return true;
      }
      if (placement.room.members.length === 0) {
        return false;
      }
      return !restricted.has(placement.roomId);
    });
  }

  private async signPublished(videoId: string): Promise<PlaybackResponse> {
    const bucket = this.storage.configuredBucket();
    if (!this.storage.isEnabled() || bucket === null) {
      throw videoHttp(
        HttpStatus.SERVICE_UNAVAILABLE,
        VideoCode.STORAGE_NOT_CONFIGURED,
        'Video storage is not configured.',
      );
    }

    const files = await this.prisma.videoFile.findMany({
      where: {
        videoId,
        kind: {
          in: [
            VideoFileKind.RENDITION,
            VideoFileKind.THUMBNAIL,
            VideoFileKind.POSTER,
          ],
        },
      },
      select: {
        videoId: true,
        kind: true,
        bucket: true,
        storageKey: true,
        mimeType: true,
      },
    });
    const published = selectPublishedPlaybackFiles(videoId, bucket, files);
    if (published === null) {
      this.logger.warn('Playback publication is incomplete');
      throw playbackUnavailable();
    }

    try {
      await this.assertPresent(published.renditionKey);
      await this.assertPresent(published.thumbnailKey);
      await this.assertPresent(published.posterKey);
      const expiresInSeconds = PLAYBACK_URL_TTL_SECONDS;
      const [rendition, thumbnail, poster] = await Promise.all([
        this.storage.presignGetObject({
          storageKey: published.renditionKey,
          expiresInSeconds,
        }),
        this.storage.presignGetObject({
          storageKey: published.thumbnailKey,
          expiresInSeconds,
        }),
        this.storage.presignGetObject({
          storageKey: published.posterKey,
          expiresInSeconds,
        }),
      ]);
      if (
        rendition.expiresInSeconds > PLAYBACK_URL_TTL_SECONDS ||
        thumbnail.expiresInSeconds > PLAYBACK_URL_TTL_SECONDS ||
        poster.expiresInSeconds > PLAYBACK_URL_TTL_SECONDS
      ) {
        throw playbackUnavailable();
      }
      const ttl = Math.min(
        rendition.expiresInSeconds,
        thumbnail.expiresInSeconds,
        poster.expiresInSeconds,
        PLAYBACK_URL_TTL_SECONDS,
      );
      return {
        renditionUrl: rendition.url,
        thumbnailUrl: thumbnail.url,
        posterUrl: poster.url,
        expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      };
    } catch (error: unknown) {
      if (error instanceof HttpException) {
        throw error;
      }
      if (isStorageError(error) && error.code === StorageErrorCode.NOT_CONFIGURED) {
        throw videoHttp(
          HttpStatus.SERVICE_UNAVAILABLE,
          VideoCode.STORAGE_NOT_CONFIGURED,
          'Video storage is not configured.',
        );
      }
      this.logger.warn(
        `Playback signing failed (${error instanceof Error ? error.name : 'Error'})`,
      );
      throw playbackUnavailable();
    }
  }

  private async assertPresent(storageKey: string): Promise<void> {
    const head = await this.storage.headObject({ storageKey });
    if (!head.exists) {
      throw playbackUnavailable();
    }
  }
}

function playbackUnavailable() {
  return videoHttp(
    HttpStatus.SERVICE_UNAVAILABLE,
    VideoCode.STORAGE_UNAVAILABLE,
    'Playback is temporarily unavailable.',
  );
}
