import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { UpdateUserStatusDto } from './update-user-status.dto.js';

describe('UpdateUserStatusDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<UpdateUserStatusDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: UpdateUserStatusDto,
    });
  }

  it('accepts only a real boolean', async () => {
    await expect(transform({ disabled: true })).resolves.toEqual({
      disabled: true,
    });
    await expect(transform({ disabled: false })).resolves.toEqual({
      disabled: false,
    });
  });

  it('rejects string booleans, a missing field, and extra fields', async () => {
    await expect(transform({ disabled: 'false' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ disabled: 'true' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      transform({ disabled: true, disabledAt: '2026-12-03T00:00:00.000Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
