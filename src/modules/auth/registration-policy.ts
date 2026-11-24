export const DISPLAY_NAME_MIN_LENGTH = 1;
export const DISPLAY_NAME_MAX_LENGTH = 60;
export const EMAIL_MIN_LENGTH = 3;
export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const NORMALIZED_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeDisplayName(value: string): string {
  return value.trim();
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidDisplayName(value: string): boolean {
  return (
    value.length >= DISPLAY_NAME_MIN_LENGTH &&
    value.length <= DISPLAY_NAME_MAX_LENGTH
  );
}

export function isValidNormalizedEmail(email: string): boolean {
  return (
    email.length >= EMAIL_MIN_LENGTH &&
    email.length <= EMAIL_MAX_LENGTH &&
    email === email.trim().toLowerCase() &&
    NORMALIZED_EMAIL.test(email)
  );
}

export function isValidPassword(password: string, email: string): boolean {
  return (
    password.length >= PASSWORD_MIN_LENGTH &&
    password.length <= PASSWORD_MAX_LENGTH &&
    /\S/.test(password) &&
    password.toLowerCase() !== email.toLowerCase()
  );
}
