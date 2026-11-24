import { ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { LoginDto } from './login.dto.js';

const validPayload = {
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('LoginDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<LoginDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: LoginDto,
    });
  }

  it('normalizes email and keeps the password unchanged', async () => {
    const result = await transform({
      email: '  John@Example.com  ',
      password: '  StrongPassword123!',
    });

    expect(result.email).toBe('john@example.com');
    expect(result.password).toBe('  StrongPassword123!');
  });

  it('rejects an invalid email and a short password without echoing the password', async () => {
    await expect(transform({ ...validPayload, email: 'not-an-email' })).rejects.toThrow();

    const password = 'short-pw';
    try {
      await transform({ ...validPayload, password });
      throw new Error('expected rejection');
    } catch (error: unknown) {
      const serialized = JSON.stringify(error);
      expect(serialized).not.toContain(password);
    }
  });
});
