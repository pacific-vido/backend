/**
 * Argon2id PHC string using PasswordService costs. It is not a user password.
 * Login verifies it when no account matches, so that path does the same work.
 */
export const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$1cWOD6Gz50DPvJYTxdGNZQ$bH6rtQhAAUUJn6RhTEa6pnJ5G7hp8LnPovQv4ePTBqQ';
