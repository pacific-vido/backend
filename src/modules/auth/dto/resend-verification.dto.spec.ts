import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { ResendVerificationDto } from './resend-verification.dto.js';

describe('ResendVerificationDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  it('normalizes the email and ignores surrounding space', async () => {
    const result = await pipe.transform(
      { email: '  John@Example.com  ' },
      { type: 'body', metatype: ResendVerificationDto },
    );

    expect(result).toEqual({ email: 'john@example.com' });
  });

  it('rejects an invalid email without echoing it', async () => {
    const error = await rejectedBody({ email: 'not-an-email' });

    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).not.toContain('not-an-email');
  });

  it('rejects unknown account fields', async () => {
    const error = await rejectedBody({
      email: 'john@example.com',
      emailVerifiedAt: null,
      userId: '11111111-1111-1111-1111-111111111111',
      passwordHash: 'injected-hash',
      displayName: 'Injected Name',
    });

    expect(error.getStatus()).toBe(400);
    const serialized = JSON.stringify(error.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain('injected-hash');
    expect(serialized).not.toContain('Injected Name');
    expect(serialized).not.toContain('11111111-1111-1111-1111-111111111111');
  });
});

async function rejectedBody(payload: object): Promise<BadRequestException> {
  try {
    await createAppValidationPipe().transform(payload, {
      type: 'body',
      metatype: ResendVerificationDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
