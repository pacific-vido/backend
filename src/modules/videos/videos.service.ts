import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import {
  Prisma,
  VideoFileKind,
  VideoProcessingStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isUuid } from '../auth/auth-ids.js';
import {
  VIDEO_LIMIT_DEFAULT,
  VIDEO_LIMIT_MAX,
  VIDEO_PAGE_DEFAULT,
  type ListVideosQueryDto,
} from './dto/list-videos-query.dto.js';
import { decimal } from './upload-snapshot.js';
import { videoValidation } from './video-api.error.js';

export interface VideoListItem {
  videoId: string;
  title: string;
  description: string;
  visibility: string;
  processingStatus: string;
  failureCode: string | null;
  createdAt: string;
  byteSize: string | null;
}

export interface VideoListResponse {
  items: VideoListItem[];
  pageInfo: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(actorId: string, query: ListVideosQueryDto): Promise<VideoListResponse> {
    if (!isUuid(actorId)) {
      throw videoValidation('Authentication is required.');
    }
    const page = query.page ?? VIDEO_PAGE_DEFAULT;
    const limit = Math.min(query.limit ?? VIDEO_LIMIT_DEFAULT, VIDEO_LIMIT_MAX);
    const where: Prisma.VideoWhereInput = {
      ownerId: actorId,
      deletedAt: null,
    };
    if (query.processingStatus) {
      where.processingStatus = query.processingStatus as VideoProcessingStatus;
    }
    try {
      const [total, rows] = await Promise.all([
        this.prisma.video.count({ where }),
        this.prisma.video.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
          select: {
            id: true,
            title: true,
            description: true,
            visibility: true,
            processingStatus: true,
            createdAt: true,
            files: {
              where: { kind: VideoFileKind.ORIGINAL },
              select: { byteSize: true },
              take: 1,
            },
            uploadSessions: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { errorCode: true },
            },
          },
        }),
      ]);
      return {
        items: rows.map((row) => ({
          videoId: row.id,
          title: row.title,
          description: row.description,
          visibility: row.visibility,
          processingStatus: row.processingStatus,
          failureCode: row.uploadSessions[0]?.errorCode ?? null,
          createdAt: row.createdAt.toISOString(),
          byteSize:
            row.files[0] === undefined ? null : decimal(row.files[0].byteSize),
        })),
        pageInfo: {
          page,
          limit,
          total,
          totalPages: total === 0 ? 0 : Math.ceil(total / limit),
        },
      };
    } catch (error: unknown) {
      this.logger.error(
        `Video library could not be read (${error instanceof Error ? error.name : 'Error'})`,
      );
      throw new InternalServerErrorException('Video library could not be read');
    }
  }
}
