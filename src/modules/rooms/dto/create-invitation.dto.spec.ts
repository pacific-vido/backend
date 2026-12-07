import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { CreateInvitationDto } from './create-invitation.dto.js';

describe('CreateInvitationDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<CreateInvitationDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: CreateInvitationDto,
    });
  }

  it('normalizes the email and accepts editor or viewer', async () => {
    await expect(
      transform({ email: '  Guest@Example.COM ', role: 'EDITOR' }),
    ).resolves.toEqual({ email: 'guest@example.com', role: 'EDITOR' });
    await expect(
      transform({ email: 'guest@example.com', role: 'VIEWER' }),
    ).resolves.toEqual({ email: 'guest@example.com', role: 'VIEWER' });
  });

  it('rejects owner, a missing role, and an invalid email', async () => {
    await expect(
      transform({ email: 'guest@example.com', role: 'OWNER' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      transform({ email: 'guest@example.com' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      transform({ email: 'not-an-email', role: 'VIEWER' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects extra fields that could reassign the room or the actor', async () => {
    await expect(
      transform({
        email: 'guest@example.com',
        role: 'VIEWER',
        roomId: '11111111-1111-4111-8111-111111111111',
        invitedById: '22222222-2222-4222-8222-222222222222',
        token: 'secret',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
