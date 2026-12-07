import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { AcceptInvitationDto } from './accept-invitation.dto.js';

describe('AcceptInvitationDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<AcceptInvitationDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: AcceptInvitationDto,
    });
  }

  it('accepts one 32-byte base64url token', async () => {
    const token = randomBytes(32).toString('base64url');

    await expect(transform({ token })).resolves.toEqual({ token });
  });

  it('rejects a short token, extra fields, and a missing token', async () => {
    await expect(transform({ token: 'short' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({
        token: randomBytes(32).toString('base64url'),
        email: 'other@example.com',
        roomId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
  });
});
