export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
export const REFRESH_TTL_MS = REFRESH_TTL_SECONDS * 1000;
export const REFRESH_TOKEN_BYTES = 32;

export const REFRESH_COOKIE_NAME = 'refresh_token';
export const REFRESH_COOKIE_PATH = '/api/auth';

export const INVALID_CREDENTIALS_MESSAGE = 'Invalid email or password.';
export const EMAIL_NOT_VERIFIED_MESSAGE = 'Email address is not verified.';
export const LOGGED_OUT_MESSAGE = 'Logged out successfully.';
export const AUTH_RATE_LIMIT_MESSAGE = 'Too many requests. Try again later.';
export const ORIGIN_REJECTED_MESSAGE = 'Origin is not allowed.';
