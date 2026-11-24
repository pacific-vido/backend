import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { ResetPasswordDto } from './reset-password.dto.js';

const token = 'a'.repeat(43);
const password = 'NewStrongPassword123!';

describe('ResetPasswordDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  it('keeps the token and the password as submitted', async () => {
    const result = await pipe.transform(
      { token, newPassword: `  ${password}` },
      { type: 'body', metatype: ResetPasswordDto },
    );

    expect(result).toEqual({ token, newPassword: `  ${password}` });
  });

  it('rejects a short, blank, or oversized password without echoing it', async () => {
    const shortPassword = 'short-pass';
    const blankPassword = ' '.repeat(12);
    const longPassword = 'A'.repeat(129);

    for (const newPassword of [shortPassword, blankPassword, longPassword]) {
      const error = await rejectedBody({ token, newPassword });
      expect(error.getStatus()).toBe(400);
      expect(JSON.stringify(error.getResponse())).not.toContain(newPassword);
    }
  });

  it('rejects unknown account fields and a huge token without echoing them', async () => {
    const injected = 'injected-hash';
    const hugeToken = 'a'.repeat(3000);
    const extra = await rejectedBody({
      token,
      newPassword: password,
      passwordHash: injected,
      userId: '11111111-1111-1111-1111-111111111111',
    });
    const huge = await rejectedBody({ token: hugeToken, newPassword: password });

    expect(extra.getStatus()).toBe(400);
    expect(huge.getStatus()).toBe(400);
    const serialized = JSON.stringify(extra.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain(injected);
    expect(serialized).not.toContain(password);
    expect(JSON.stringify(huge.getResponse())).not.toContain(hugeToken);
  });
});

async function rejectedBody(payload: object): Promise<BadRequestException> {
  try {
    await createAppValidationPipe().transform(payload, {
      type: 'body',
      metatype: ResetPasswordDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
