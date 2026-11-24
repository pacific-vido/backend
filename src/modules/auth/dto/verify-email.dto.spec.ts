import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { VerifyEmailDto } from './verify-email.dto.js';

describe('VerifyEmailDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  it('accepts a string token and drops nothing else onto the dto', async () => {
    const token = 'a'.repeat(43);
    const result = await pipe.transform(
      { token },
      { type: 'body', metatype: VerifyEmailDto },
    );

    expect(result).toBeInstanceOf(VerifyEmailDto);
    expect(result).toEqual({ token });
  });

  it('rejects a non-string token without echoing it', async () => {
    const error = await rejectedBody({ token: { raw: 'super-secret-token' } });

    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).not.toContain(
      'super-secret-token',
    );
  });

  it('rejects unknown account fields', async () => {
    const error = await rejectedBody({
      token: 'a'.repeat(43),
      emailVerifiedAt: '2026-06-01T00:00:00.000Z',
      userId: '11111111-1111-1111-1111-111111111111',
      tokenHash: 'injected-hash',
    });

    expect(error.getStatus()).toBe(400);
    const serialized = JSON.stringify(error.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain('injected-hash');
    expect(serialized).not.toContain('11111111-1111-1111-1111-111111111111');
  });
});

async function rejectedBody(payload: object): Promise<BadRequestException> {
  try {
    await createAppValidationPipe().transform(payload, {
      type: 'body',
      metatype: VerifyEmailDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
