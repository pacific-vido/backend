import { describe, expect, it } from 'vitest';
import {
  ARGON2ID_MEMORY_COST_KIB,
  ARGON2ID_PARALLELISM,
  ARGON2ID_TIME_COST,
  PasswordService,
} from './password.service.js';

const password = 'StrongPassword123!';

describe('PasswordService', () => {
  const service = new PasswordService();

  it('stores an Argon2id PHC hash with the cost parameters', async () => {
    const passwordHash = await service.hash(password);

    expect(passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(passwordHash).toContain(
      `m=${ARGON2ID_MEMORY_COST_KIB},t=${ARGON2ID_TIME_COST},p=${ARGON2ID_PARALLELISM}`,
    );
    expect(passwordHash.length).toBeGreaterThanOrEqual(20);
    expect(passwordHash.length).toBeLessThanOrEqual(500);
    expect(passwordHash).not.toContain(password);
    await expect(service.verify(password, passwordHash)).resolves.toBe(true);
    await expect(
      service.verify('AnotherPassword123!', passwordHash),
    ).resolves.toBe(false);
  });
});
