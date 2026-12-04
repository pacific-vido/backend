import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { ListRoomsQueryDto } from './list-rooms-query.dto.js';

describe('ListRoomsQueryDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<ListRoomsQueryDto> {
    return pipe.transform(payload, {
      type: 'query',
      metatype: ListRoomsQueryDto,
    });
  }

  it('converts pagination, trims search, and accepts a scope', async () => {
    const result = await transform({
      page: '2',
      limit: '20',
      search: '  training  ',
      scope: 'owned',
    });

    expect(result).toEqual({
      page: 2,
      limit: 20,
      search: 'training',
      scope: 'owned',
    });
  });

  it('treats a blank search as absent and accepts the maximum limit', async () => {
    const result = await transform({
      search: '   ',
      limit: '100',
      scope: 'shared',
    });

    expect(result.search).toBeUndefined();
    expect(result.limit).toBe(100);
    expect(result.scope).toBe('shared');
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

  it('rejects an unknown scope and extra fields', async () => {
    await expect(transform({ scope: 'public' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ scope: 'OWNER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ scope: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({ ownerId: '11111111-1111-4111-8111-111111111111' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
