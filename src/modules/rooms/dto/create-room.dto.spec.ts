import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { CreateRoomDto } from './create-room.dto.js';

describe('CreateRoomDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<CreateRoomDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: CreateRoomDto,
    });
  }

  it('trims the title and allows a missing description', async () => {
    const result = await transform({ title: '  Personal training  ' });

    expect(result).toEqual({ title: 'Personal training' });
    expect(result.description).toBeUndefined();
  });

  it('trims a description and accepts the maximum lengths', async () => {
    const title = 'A'.repeat(80);
    const description = 'B'.repeat(400);
    const result = await transform({
      title: `  ${title}  `,
      description: `  ${description}  `,
    });

    expect(result).toEqual({ title, description });
  });

  it('accepts an empty description', async () => {
    const result = await transform({
      title: 'Personal training',
      description: '   ',
    });

    expect(result.description).toBe('');
  });

  it('rejects an empty, blank, or oversized title', async () => {
    await expect(transform({ title: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ title: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ title: 'A'.repeat(81) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects an oversized description', async () => {
    await expect(
      transform({ title: 'Room', description: 'B'.repeat(401) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects null, non-strings, and a missing title', async () => {
    await expect(transform({ title: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ title: 12 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({ title: 'Room', description: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      transform({ title: 'Room', description: 12 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects owner, role, visibility, and other extra fields', async () => {
    const extra = {
      title: 'Personal training',
      ownerId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      role: 'OWNER',
      globalRole: 'SUPER_ADMIN',
      visibility: 'PUBLIC',
      members: [],
      myRole: 'OWNER',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const error = await rejected(extra);

    expect(JSON.stringify(error.getResponse())).not.toContain(extra.ownerId);
    expect(JSON.stringify(error.getResponse())).not.toContain('SUPER_ADMIN');
    expect(JSON.stringify(error.getResponse())).not.toContain('PUBLIC');
  });

  async function rejected(payload: object): Promise<BadRequestException> {
    try {
      await transform(payload);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BadRequestException);
      return error as BadRequestException;
    }
    throw new Error('validation accepted an invalid room');
  }
});
