import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { GlobalRole } from '../../../generated/prisma/client.js';
import { ListUsersQueryDto } from './list-users-query.dto.js';

describe('ListUsersQueryDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<ListUsersQueryDto> {
    return pipe.transform(payload, {
      type: 'query',
      metatype: ListUsersQueryDto,
    });
  }

  it('trims search and converts a false query flag without Boolean("false")', async () => {
    const result = await transform({
      page: '2',
      limit: '20',
      search: '  john  ',
      role: 'USER',
      status: 'active',
      emailVerified: 'false',
    });

    expect(result).toEqual({
      page: 2,
      limit: 20,
      search: 'john',
      role: GlobalRole.USER,
      status: 'active',
      emailVerified: false,
    });
  });

  it('treats a blank search as absent and accepts the maximum limit', async () => {
    const result = await transform({
      search: '   ',
      limit: '100',
      emailVerified: 'true',
    });

    expect(result.search).toBeUndefined();
    expect(result.limit).toBe(100);
    expect(result.emailVerified).toBe(true);
    expect(result.page).toBeUndefined();
  });

  it('rejects fractional, negative, and oversized pagination', async () => {
    await expect(transform({ page: '1.5' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ page: '-1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ page: '0' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ limit: '1.2' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ limit: '101' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ limit: '0' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects a search longer than 100 characters', async () => {
    await expect(transform({ search: 'a'.repeat(101) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects an unknown role, status, boolean, and extra field', async () => {
    await expect(transform({ role: 'OWNER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ role: 'user' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ status: 'enabled' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ emailVerified: 'yes' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ emailVerified: '0' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({ actorId: '11111111-1111-4111-8111-111111111111' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
