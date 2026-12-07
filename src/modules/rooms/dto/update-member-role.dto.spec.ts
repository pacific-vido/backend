import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { UpdateMemberRoleDto } from './update-member-role.dto.js';

describe('UpdateMemberRoleDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<UpdateMemberRoleDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: UpdateMemberRoleDto,
    });
  }

  it('accepts editor and viewer', async () => {
    await expect(transform({ role: 'EDITOR' })).resolves.toEqual({
      role: 'EDITOR',
    });
    await expect(transform({ role: 'VIEWER' })).resolves.toEqual({
      role: 'VIEWER',
    });
  });

  it('rejects owner and extra identity fields', async () => {
    await expect(transform({ role: 'OWNER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({
        role: 'EDITOR',
        userId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
  });
});
