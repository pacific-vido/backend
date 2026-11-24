import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { UpdateProfileDto } from './update-profile.dto.js';

describe('UpdateProfileDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  it('trims the display name', async () => {
    const result = await pipe.transform(
      { displayName: '  Ada Lovelace  ' },
      { type: 'body', metatype: UpdateProfileDto },
    );

    expect(result).toEqual({ displayName: 'Ada Lovelace' });
  });

  it('accepts a name of 60 characters', async () => {
    const displayName = 'A'.repeat(60);
    const result = await pipe.transform(
      { displayName },
      { type: 'body', metatype: UpdateProfileDto },
    );

    expect(result).toEqual({ displayName });
  });

  it('rejects an empty, blank, or oversized name', async () => {
    for (const displayName of ['', '   ', 'A'.repeat(61)]) {
      const error = await rejectedBody({ displayName });
      expect(error.getStatus()).toBe(400);
      expect(JSON.stringify(error.getResponse())).not.toContain('passwordHash');
    }
  });

  it('rejects unknown account fields without echoing them', async () => {
    const injected = 'injected-hash';
    const error = await rejectedBody({
      displayName: 'Ada Lovelace',
      userId: '11111111-1111-4111-8111-111111111111',
      globalRole: 'SUPER_ADMIN',
      disabledAt: null,
      emailVerifiedAt: '2026-11-21T00:00:00.000Z',
      passwordHash: injected,
      email: 'other@example.com',
      avatarBucket: 'secret-bucket',
      avatarStorageKey: 'avatars/secret',
      avatarMimeType: 'image/png',
      avatarByteSize: 12,
    });

    expect(error.getStatus()).toBe(400);
    const serialized = JSON.stringify(error.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain(injected);
    expect(serialized).not.toContain('SUPER_ADMIN');
    expect(serialized).not.toContain('secret-bucket');
    expect(serialized).not.toContain('avatars/secret');
  });
});

async function rejectedBody(payload: object): Promise<BadRequestException> {
  try {
    await createAppValidationPipe().transform(payload, {
      type: 'body',
      metatype: UpdateProfileDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
