import { isUuid } from '../../auth/auth-ids.js';

const ATTEMPT = /^[1-9]\d{0,4}$/;

export interface PlaybackFileRow {
  videoId: string;
  kind: string;
  bucket: string;
  storageKey: string;
  mimeType: string;
}

export interface PublishedPlaybackFiles {
  renditionKey: string;
  thumbnailKey: string;
  posterKey: string;
}

interface ParsedDerivative {
  jobId: string;
  attempt: number;
}

/**
 * Selects the published rendition, thumbnail, and poster for one READY video.
 * Keys are read from video_files and checked against the worker publication
 * layout. The original is never selected. Incoherent or foreign rows fail.
 */
export function selectPublishedPlaybackFiles(
  videoId: string,
  bucket: string,
  files: readonly PlaybackFileRow[],
): PublishedPlaybackFiles | null {
  if (!isUuid(videoId) || bucket.length === 0) {
    return null;
  }
  const owned = files.filter((file) => file.videoId === videoId);
  if (owned.some((file) => file.bucket !== bucket)) {
    return null;
  }
  const renditions = owned.filter((file) => file.kind === 'RENDITION');
  const thumbnails = owned.filter((file) => file.kind === 'THUMBNAIL');
  const posters = owned.filter((file) => file.kind === 'POSTER');
  if (
    thumbnails.length !== 1 ||
    posters.length !== 1 ||
    renditions.length === 0
  ) {
    return null;
  }
  const thumbnail = thumbnails[0];
  const poster = posters[0];
  if (thumbnail === undefined || poster === undefined) {
    return null;
  }
  if (
    thumbnail.mimeType !== 'image/webp' ||
    poster.mimeType !== 'image/webp'
  ) {
    return null;
  }
  const thumbnailId = parseDerivativeKey(
    videoId,
    thumbnail.storageKey,
    'thumbnails',
    '.webp',
  );
  const posterId = parseDerivativeKey(
    videoId,
    poster.storageKey,
    'posters',
    '.webp',
  );
  if (
    thumbnailId === null ||
    posterId === null ||
    thumbnailId.jobId !== posterId.jobId ||
    thumbnailId.attempt !== posterId.attempt
  ) {
    return null;
  }
  const matching = renditions
    .map((file) => ({
      file,
      parsed: parseDerivativeKey(
        videoId,
        file.storageKey,
        'renditions',
        '.mp4',
      ),
    }))
    .filter(
      (entry) =>
        entry.parsed !== null &&
        entry.file.mimeType === 'video/mp4' &&
        entry.parsed.jobId === thumbnailId.jobId &&
        entry.parsed.attempt === thumbnailId.attempt,
    )
    .sort((left, right) =>
      left.file.storageKey.localeCompare(right.file.storageKey),
    );
  const chosen = matching[0];
  if (chosen === undefined) {
    return null;
  }
  return {
    renditionKey: chosen.file.storageKey,
    thumbnailKey: thumbnail.storageKey,
    posterKey: poster.storageKey,
  };
}

function parseDerivativeKey(
  videoId: string,
  storageKey: string,
  folder: 'renditions' | 'thumbnails' | 'posters',
  extension: '.mp4' | '.webp',
): ParsedDerivative | null {
  const prefix = `videos/${videoId.toLowerCase()}/${folder}/`;
  if (!storageKey.toLowerCase().startsWith(prefix)) {
    return null;
  }
  const rest = storageKey.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) {
    return null;
  }
  const jobId = rest.slice(0, slash);
  const fileName = rest.slice(slash + 1);
  if (!isUuid(jobId) || !fileName.startsWith('attempt-') || !fileName.endsWith(extension)) {
    return null;
  }
  const attemptText = fileName.slice('attempt-'.length, fileName.length - extension.length);
  if (!ATTEMPT.test(attemptText)) {
    return null;
  }
  const attempt = Number(attemptText);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10_000) {
    return null;
  }
  const expected = `videos/${videoId.toLowerCase()}/${folder}/${jobId.toLowerCase()}/attempt-${attempt}${extension}`;
  if (storageKey !== expected && storageKey.toLowerCase() !== expected) {
    return null;
  }
  return { jobId: jobId.toLowerCase(), attempt };
}
