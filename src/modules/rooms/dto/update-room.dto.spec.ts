import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { UpdateRoomDto } from './update-room.dto.js';

describe('UpdateRoomDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<UpdateRoomDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: UpdateRoomDto,
    });
  }

  it('accepts a title only, a description only, or both', async () => {
    await expect(transform({ title: '  Updated title  ' })).resolves.toEqual({
      title: 'Updated title',
    });
    await expect(transform({ description: '  Notes  ' })).resolves.toEqual({
      description: 'Notes',
    });
    await expect(
      transform({ title: 'Updated title', description: '' }),
    ).resolves.toEqual({
      title: 'Updated title',
      description: '',
    });
  });

  it('accepts an empty description and the maximum lengths', async () => {
    const title = 'A'.repeat(80);
    const description = 'B'.repeat(400);

    await expect(
      transform({ description: '   ' }),
    ).resolves.toEqual({ description: '' });
    await expect(transform({ title, description })).resolves.toEqual({
      title,
      description,
    });
  });

  it('rejects an empty patch', async () => {
    await expect(transform({})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a blank or oversized title and an oversized description', async () => {
    await expect(transform({ title: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ title: 'A'.repeat(81) })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      transform({ description: 'B'.repeat(401) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects null and non-strings', async () => {
    await expect(transform({ title: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ description: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ title: 12 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(transform({ description: false })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects owner, role, and visibility fields', async () => {
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const error = await rejected({
      title: 'Updated title',
      ownerId,
      role: 'OWNER',
      globalRole: 'SUPER_ADMIN',
      visibility: 'PUBLIC',
      myRole: 'EDITOR',
    });

    expect(JSON.stringify(error.getResponse())).not.toContain(ownerId);
    expect(JSON.stringify(error.getResponse())).not.toContain('PUBLIC');
  });

  async function rejected(payload: object): Promise<BadRequestException> {
    try {
      await transform(payload);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(BadRequestException);
      return error as BadRequestException;
    }
    throw new Error('validation accepted an invalid room patch');
  }
});
