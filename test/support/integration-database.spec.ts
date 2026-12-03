import { describe, expect, it } from 'vitest';
import {
  assertSafeIntegrationUrl,
  resolveIntegrationDatabase,
} from './integration-database.js';

const APPLICATION =
  'postgresql://user:password@127.0.0.1:5432/pacificvido_test';
const INTEGRATION =
  'postgresql://user:password@127.0.0.1:5432/pacificvido_integration_test';

describe('integration database guard', () => {
  it('skips when the integration URL is not configured', () => {
    expect(resolveIntegrationDatabase({})).toEqual({ status: 'skipped' });
  });

  it('accepts a different local test database only with the confirmation flag', () => {
    expect(
      resolveIntegrationDatabase({
        INTEGRATION_DATABASE_URL: INTEGRATION,
        INTEGRATION_DATABASE_CONFIRM: 'pacificvido-integration',
        DATABASE_URL: APPLICATION,
      }),
    ).toEqual({ status: 'ready', url: INTEGRATION });
  });

  it('refuses a hosted database, the application database, and a non-test name', () => {
    expect(() =>
      assertSafeIntegrationUrl(
        'postgresql://user:password@postgres.railway.internal:5432/pacificvido_test',
        { DATABASE_URL: APPLICATION },
      ),
    ).toThrow(/host must be local/);
    expect(() =>
      assertSafeIntegrationUrl(APPLICATION, { DATABASE_URL: APPLICATION }),
    ).toThrow(/must not be the application DATABASE_URL/);
    expect(() =>
      assertSafeIntegrationUrl(
        'postgresql://user:password@127.0.0.1:5432/pacificvido',
        {},
      ),
    ).toThrow(/must include "test"/);
    expect(() =>
      assertSafeIntegrationUrl(
        'postgresql://user:password@127.0.0.1:5432/production_test',
        {},
      ),
    ).toThrow(/production/);
    expect(() =>
      resolveIntegrationDatabase({
        INTEGRATION_DATABASE_URL: INTEGRATION,
        INTEGRATION_DATABASE_CONFIRM: 'yes',
      }),
    ).toThrow(/INTEGRATION_DATABASE_CONFIRM/);
  });
});
