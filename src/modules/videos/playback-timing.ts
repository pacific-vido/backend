/**
 * Temporary process-local playback issuance limits (VIDEO-020).
 * They reset on restart, are not shared across API instances, and do not
 * read X-Forwarded-For. They are not Accepted permanent limits.
 */
export const PLAYBACK_RATE_WINDOW_MS = 5 * 60 * 1000;
export const PLAYBACK_RATE_MAX_AUTHENTICATED = 60;
export const PLAYBACK_RATE_MAX_ANONYMOUS = 30;
