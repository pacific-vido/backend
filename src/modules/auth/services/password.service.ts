import { Injectable } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import type { Options } from '@node-rs/argon2';

/** OWASP minimum Argon2id memory cost. Each parameter is stored in the PHC hash. */
export const ARGON2ID_MEMORY_COST_KIB = 19_456;
export const ARGON2ID_TIME_COST = 2;
export const ARGON2ID_PARALLELISM = 1;
export const ARGON2ID_HASH_LENGTH = 32;

// `@node-rs/argon2` publishes Algorithm as a const enum. isolatedModules cannot
// read Algorithm.Argon2id, and 2 is that variant.
const ARGON2ID_ALGORITHM = 2 as NonNullable<Options['algorithm']>;

@Injectable()
export class PasswordService {
  hash(password: string): Promise<string> {
    return hash(password, {
      algorithm: ARGON2ID_ALGORITHM,
      memoryCost: ARGON2ID_MEMORY_COST_KIB,
      timeCost: ARGON2ID_TIME_COST,
      parallelism: ARGON2ID_PARALLELISM,
      outputLen: ARGON2ID_HASH_LENGTH,
    });
  }

  verify(password: string, passwordHash: string): Promise<boolean> {
    return verify(passwordHash, password);
  }
}
