import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationPath = path.join(
  process.cwd(),
  'prisma/migrations/20261210191000_video_upload_and_processing_foundation/migration.sql',
);

const preservedTriggers = [
  'videos_soft_delete_cleanup_trg',
  'videos_deleted_at_immutable_trg',
  'videos_owner_immutable_trg',
  'room_videos_place_rules_trg',
];

const compositeForeignKeys = [
  'room_video_restrictions_member_fk',
  'room_video_restrictions_placement_fk',
  'video_comments_parent_video_fk',
];

function migrationSqlFiles(): string[] {
  const root = path.join(process.cwd(), 'prisma/migrations');
  return readdirSync(root)
    .map((entry) => path.join(root, entry))
    .filter((entry) => statSync(entry).isDirectory())
    .map((entry) => path.join(entry, 'migration.sql'))
    .filter((entry) => statSync(entry).isFile())
    .sort();
}

describe('video foundation migration', () => {
  const sql = readFileSync(migrationPath, 'utf8');

  it('only creates the new upload foundation', () => {
    expect(sql).toContain('CREATE TYPE "video_upload_session_status"');
    expect(sql).toContain('CREATE TYPE "video_processing_job_status"');
    expect(sql).toContain('CREATE TABLE "video_upload_sessions"');
    expect(sql).toContain('CREATE TABLE "video_processing_jobs"');
    expect(sql).toContain('video_upload_sessions_owner_trg');
    expect(sql).toContain('video_processing_jobs_original_trg');
    expect(sql).toContain('videos_processing_files_trg');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql).toContain("SET LOCAL statement_timeout = '60s'");
    expect(sql).not.toMatch(/^\s*DROP\b/im);
    expect(sql).not.toMatch(/^\s*TRUNCATE\b/im);
    expect(sql).not.toMatch(/^\s*DELETE\s+FROM\b/im);
    expect(sql).not.toMatch(/^\s*UPDATE\s+(?!OF\b)/im);
    expect(sql).not.toContain('CONCURRENTLY');
    expect(sql).not.toContain('db push');
  });

  it('does not rewrite the existing video triggers or enum', () => {
    for (const name of preservedTriggers) {
      expect(sql).not.toContain(name);
    }
    expect(sql).not.toContain('video_files_one_original_key');
    expect(sql).not.toContain('video_processing_status');
    expect(sql).toContain("'CANCELLED'");
    const alters = sql.match(/ALTER TABLE "[^"]+"/g) ?? [];
    expect(alters.every((statement) => (
      statement === 'ALTER TABLE "video_upload_sessions"' ||
      statement === 'ALTER TABLE "video_processing_jobs"'
    ))).toBe(true);
  });

  it('does not drop the composite foreign keys Prisma cannot model', () => {
    const files = migrationSqlFiles();
    expect(files.length).toBeGreaterThan(0);
    const mvp = files.find((file) => file.includes('20261120180000_pacificvido_mvp_schema'));
    expect(mvp).toBeDefined();
    const mvpSql = readFileSync(mvp ?? '', 'utf8');
    for (const name of compositeForeignKeys) {
      expect(mvpSql).toContain(`ADD CONSTRAINT ${name}`);
      for (const file of files) {
        const body = readFileSync(file, 'utf8');
        expect(body).not.toMatch(
          new RegExp(`DROP\\s+CONSTRAINT\\s+"?${name}"?`, 'i'),
        );
      }
    }
  });
});
