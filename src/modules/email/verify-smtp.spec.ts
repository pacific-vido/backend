import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isDirectExecution } from './verify-smtp.js';

describe('verify-smtp entry', () => {
  it('does not treat the test runner as the SMTP diagnostic', () => {
    expect(isDirectExecution(process.argv[1], import.meta.filename)).toBe(
      false,
    );
  });

  it('recognizes only the file node was started with', () => {
    const filename = path.resolve(os.tmpdir(), 'pacificvido-verify-smtp.js');
    const other = path.resolve(os.tmpdir(), 'other-script.js');

    expect(isDirectExecution(filename, filename)).toBe(true);
    expect(isDirectExecution(other, filename)).toBe(false);
    expect(isDirectExecution(undefined, filename)).toBe(false);
  });
});
