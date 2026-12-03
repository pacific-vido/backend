import { afterEach, describe, expect, it, vi } from 'vitest';
import { BootstrapSuperAdminError } from '../modules/admin/bootstrap-super-admin.error.js';
import {
  isDirectExecution,
  readBootstrapUserId,
  runBootstrapSuperAdmin,
} from './bootstrap-super-admin.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

describe('bootstrap super administrator command', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads --user-id from either form and ignores the test runner as an entry point', () => {
    expect(readBootstrapUserId(['--user-id', USER_ID])).toBe(USER_ID);
    expect(readBootstrapUserId(['--', `--user-id=${USER_ID}`])).toBe(USER_ID);
    expect(isDirectExecution(process.argv[1], import.meta.filename)).toBe(
      false,
    );
  });

  it('exits 0 after a successful promotion', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const promote = vi.fn(async () => undefined);

    const code = await runBootstrapSuperAdmin(
      [`--user-id=${USER_ID}`],
      promote,
    );

    expect(code).toBe(0);
    expect(promote).toHaveBeenCalledWith(USER_ID);
    expect(log).toHaveBeenCalledWith('Super administrator is ready.');
    expect(error).not.toHaveBeenCalled();
  });

  it('exits 1 for a missing id, an invalid id, and a failed transaction', async () => {
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await expect(runBootstrapSuperAdmin([], vi.fn())).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith('user-id is required');

    error.mockClear();
    const promote = vi.fn(async () => {
      throw new BootstrapSuperAdminError('user-id must be a UUID');
    });
    await expect(
      runBootstrapSuperAdmin(['--user-id=not-a-uuid'], promote),
    ).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith('user-id must be a UUID');

    error.mockClear();
    const failed = vi.fn(async () => {
      throw new Error('database exploded with postgresql://secret@db/prod');
    });
    await expect(
      runBootstrapSuperAdmin([`--user-id=${USER_ID}`], failed),
    ).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith('Bootstrap could not be completed');
    expect(error.mock.calls.join('\n')).not.toContain('postgresql://');
  });
});
