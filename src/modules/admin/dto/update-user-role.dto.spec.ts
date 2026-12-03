import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { GlobalRole } from '../../../generated/prisma/client.js';
import { UpdateUserRoleDto } from './update-user-role.dto.js';

describe('UpdateUserRoleDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<UpdateUserRoleDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: UpdateUserRoleDto,
    });
  }

  it('accepts each global role', async () => {
    await expect(transform({ globalRole: 'USER' })).resolves.toEqual({
      globalRole: GlobalRole.USER,
    });
    await expect(transform({ globalRole: 'MODERATOR' })).resolves.toEqual({
      globalRole: GlobalRole.MODERATOR,
    });
    await expect(transform({ globalRole: 'SUPER_ADMIN' })).resolves.toEqual({
      globalRole: GlobalRole.SUPER_ADMIN,
    });
  });

  it('rejects a missing, unknown, or extra field', async () => {
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
    await expect(transform({ globalRole: 'OWNER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({
        globalRole: 'USER',
        actorId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
