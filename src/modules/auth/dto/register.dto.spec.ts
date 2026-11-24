import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { RegisterDto } from './register.dto.js';

const validPayload = {
  displayName: 'John Smith',
  email: 'john@example.com',
  password: 'StrongPassword123!',
};

describe('RegisterDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  async function transform(payload: object): Promise<RegisterDto> {
    return pipe.transform(payload, {
      type: 'body',
      metatype: RegisterDto,
    });
  }

  it('normalizes email and display name and keeps the password unchanged', async () => {
    const result = await transform({
      displayName: '  John Smith  ',
      email: '  John@Example.com  ',
      password: '  StrongPassword123!',
    });

    expect(result.displayName).toBe('John Smith');
    expect(result.email).toBe('john@example.com');
    expect(result.password).toBe('  StrongPassword123!');
  });

  it('rejects an invalid email', async () => {
    await expectInvalid(
      { ...validPayload, email: 'not-an-email' },
      validPayload.password,
    );
  });

  it('rejects a short password without echoing it', async () => {
    const password = 'short-pw';
    await expectInvalid({ ...validPayload, password }, password);
  });

  it('rejects an empty display name', async () => {
    await expectInvalid(
      { ...validPayload, displayName: '   ' },
      validPayload.password,
    );
  });

  it('rejects a password that matches the email', async () => {
    await expectInvalid(
      {
        displayName: 'John Smith',
        email: 'John@Example.com',
        password: 'john@example.com',
      },
      'john@example.com',
    );
  });

  it('rejects a password made only of spaces', async () => {
    const password = '            ';
    await expectInvalid({ ...validPayload, password }, password);
  });

  it('rejects unknown input fields', async () => {
    const error = await rejectedBody({
      ...validPayload,
      globalRole: 'SUPER_ADMIN',
      passwordHash: 'injected-hash',
      emailVerifiedAt: '2026-11-21T00:00:00.000Z',
      disabledAt: null,
      id: '11111111-1111-1111-1111-111111111111',
    });

    expect(error.getStatus()).toBe(400);
    const serialized = JSON.stringify(error.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain(validPayload.password);
    expect(serialized).not.toContain('injected-hash');
    expect(serialized).not.toContain('SUPER_ADMIN');
  });
});

async function expectInvalid(payload: object, secret: string): Promise<void> {
  const error = await rejectedBody(payload);
  expect(error.getStatus()).toBe(400);
  expect(JSON.stringify(error.getResponse())).not.toContain(secret);
}

async function rejectedBody(payload: object): Promise<BadRequestException> {
  const pipe = createAppValidationPipe();
  try {
    await pipe.transform(payload, {
      type: 'body',
      metatype: RegisterDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
