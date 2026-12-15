/** Development and production video buckets. One environment uses one of them. */
export const DEV_VIDEO_BUCKET = 'pacificvido-dev-videos';
export const PROD_VIDEO_BUCKET = 'pacificvido-prod-videos';

export const STORAGE_REGION = 'auto';

/**
 * Initial default from VIDEO-022. Not an Accepted permanent limit.
 * Presigned UploadPart URLs use this TTL unless a caller passes a shorter one.
 */
export const UPLOAD_PART_URL_TTL_SECONDS = 900;

/**
 * Initial playback TTL. DB-111 already accepts that a signature can outlive
 * an access revocation for five minutes. This constant is that window.
 */
export const PLAYBACK_URL_TTL_SECONDS = 300;

/**
 * User metadata written by CreateMultipartUpload.
 * The value is the server session id. A client fingerprint is never stored here.
 */
export const UPLOAD_SESSION_METADATA_KEY = 'pv-session';

/** Server identity of one processing attempt. Values are not user input. */
export const DERIVATIVE_JOB_METADATA_KEY = 'pv-job';
export const DERIVATIVE_ATTEMPT_METADATA_KEY = 'pv-attempt';
export const DERIVATIVE_FENCE_METADATA_KEY = 'pv-fence';

/** Metadata calls: Head, List, Create, Abort, Delete. */
export const METADATA_TIMEOUT_MS = 10_000;

/** CompleteMultipartUpload can take longer than a metadata read. */
export const COMPLETE_TIMEOUT_MS = 60_000;

/**
 * Ceiling for a streaming PutObject or for receiving GetObject headers.
 * The body of a GetObject is not cut off by the metadata timeout.
 */
export const TRANSFER_TIMEOUT_MS = 60 * 60 * 1000;

/** One initial attempt plus retries. Create and Complete are not included. */
export const READ_MAX_ATTEMPTS = 3;

export const READ_RETRY_BASE_DELAY_MS = 50;

export const MIN_PART_NUMBER = 1;
export const MAX_PART_NUMBER = 10_000;

/** S3 protocol maximum for one UploadPart or one PutObject. Not the product part size. */
export const S3_MAX_SINGLE_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

export const LIST_PAGE_SIZE = 1000;
export const MAX_LIST_PAGES = 20;

export const STORAGE_KEY_MAX_LENGTH = 1024;
export const UPLOAD_ID_MAX_LENGTH = 2048;
export const ETAG_MAX_LENGTH = 1024;
export const MAX_ATTEMPT_NUMBER = 10_000;
