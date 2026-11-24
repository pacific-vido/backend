import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { createAppValidationPipe } from '../../../common/validation.pipe.js';
import { ChangePasswordDto } from './change-password.dto.js';

const currentPassword = 'OldPassword123!';
const newPassword = 'NewPassword123!';

describe('ChangePasswordDto', () => {
  const pipe: ValidationPipe = createAppValidationPipe();

  it('keeps both passwords as submitted', async () => {
    const result = await pipe.transform(
      { currentPassword: `  ${currentPassword}`, newPassword: ` ${newPassword}` },
      { type: 'body', metatype: ChangePasswordDto },
    );

    expect(result).toEqual({
      currentPassword: `  ${currentPassword}`,
      newPassword: ` ${newPassword}`,
    });
  });

  it('rejects a short, blank, or oversized password without echoing it', async () => {
    const shortPassword = 'short-pass';
    const blankPassword = ' '.repeat(12);
    const longPassword = 'A'.repeat(129);

    for (const candidate of [shortPassword, blankPassword, longPassword]) {
      const current = await rejectedBody({
        currentPassword: candidate,
        newPassword,
      });
      const next = await rejectedBody({
        currentPassword,
        newPassword: candidate,
      });
      expect(current.getStatus()).toBe(400);
      expect(next.getStatus()).toBe(400);
      expect(JSON.stringify(current.getResponse())).not.toContain(candidate);
      expect(JSON.stringify(next.getResponse())).not.toContain(candidate);
      expect(JSON.stringify(next.getResponse())).not.toContain(currentPassword);
    }
  });

  it('rejects unknown account fields without echoing secrets', async () => {
    const injected = 'injected-hash';
    const error = await rejectedBody({
      currentPassword,
      newPassword,
      userId: '11111111-1111-4111-8111-111111111111',
      passwordHash: injected,
      globalRole: 'SUPER_ADMIN',
    });

    expect(error.getStatus()).toBe(400);
    const serialized = JSON.stringify(error.getResponse());
    expect(serialized).toContain('should not exist');
    expect(serialized).not.toContain(injected);
    expect(serialized).not.toContain(currentPassword);
    expect(serialized).not.toContain(newPassword);
    expect(serialized).not.toContain('SUPER_ADMIN');
  });
});

async function rejectedBody(payload: object): Promise<BadRequestException> {
  try {
    await createAppValidationPipe().transform(payload, {
      type: 'body',
      metatype: ChangePasswordDto,
    });
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(BadRequestException);
    return error as BadRequestException;
  }
  throw new Error('Expected validation to fail');
}
