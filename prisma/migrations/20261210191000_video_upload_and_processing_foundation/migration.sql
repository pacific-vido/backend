-- Additive upload foundation: two enums, two tables, their constraints,
-- indexes, and three new triggers. Existing tables, enums, triggers, and
-- rows are not modified. PostgreSQL fires same-event triggers by name;
-- these names do not replace an existing trigger.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- CreateEnum
CREATE TYPE "video_upload_session_status" AS ENUM ('INITIALIZING', 'OPEN', 'COMPLETING', 'COMPLETED', 'ABORTING', 'ABORTED', 'EXPIRED', 'FAILED');

-- CreateEnum
CREATE TYPE "video_processing_job_status" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "video_upload_sessions" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "initiated_by_id" UUID NOT NULL,
    "idempotency_key" UUID,
    "request_hash" TEXT,
    "status" "video_upload_session_status" NOT NULL DEFAULT 'INITIALIZING',
    "bucket" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "upload_id" TEXT,
    "declared_byte_size" BIGINT NOT NULL,
    "part_size_bytes" INTEGER NOT NULL,
    "part_count" INTEGER NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_fingerprint" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "fence" INTEGER NOT NULL DEFAULT 0,
    "operation_id" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "video_upload_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_processing_jobs" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "source_file_id" UUID NOT NULL,
    "status" "video_processing_job_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "run_after" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_until" TIMESTAMPTZ(6),
    "locked_by" TEXT,
    "fence" INTEGER NOT NULL DEFAULT 0,
    "permanent" BOOLEAN NOT NULL DEFAULT false,
    "last_error_code" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "video_processing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "video_upload_sessions_one_active_video_key" ON "video_upload_sessions"("video_id") WHERE (status = 'INITIALIZING' OR status = 'OPEN' OR status = 'COMPLETING' OR status = 'ABORTING');

-- CreateIndex
CREATE UNIQUE INDEX "video_upload_sessions_idempotency_key" ON "video_upload_sessions"("initiated_by_id", "idempotency_key") WHERE (idempotency_key IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "video_upload_sessions_bucket_storage_key_key" ON "video_upload_sessions"("bucket", "storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "video_upload_sessions_upload_id_key" ON "video_upload_sessions"("upload_id") WHERE (upload_id IS NOT NULL);

-- CreateIndex
CREATE INDEX "video_upload_sessions_initializing_updated_at_idx" ON "video_upload_sessions"("updated_at") WHERE (status = 'INITIALIZING');

-- CreateIndex
CREATE INDEX "video_upload_sessions_open_expires_at_idx" ON "video_upload_sessions"("expires_at") WHERE (status = 'OPEN');

-- CreateIndex
CREATE INDEX "video_upload_sessions_operation_lease_idx" ON "video_upload_sessions"("lease_until") WHERE (status = 'COMPLETING' OR status = 'ABORTING');

-- CreateIndex
CREATE INDEX "video_upload_sessions_active_initiated_by_idx" ON "video_upload_sessions"("initiated_by_id") WHERE (status = 'INITIALIZING' OR status = 'OPEN' OR status = 'COMPLETING' OR status = 'ABORTING');

-- CreateIndex
CREATE INDEX "video_upload_sessions_video_id_created_at_idx" ON "video_upload_sessions"("video_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "video_processing_jobs_one_active_video_key" ON "video_processing_jobs"("video_id") WHERE (status = 'PENDING' OR status = 'RUNNING');

-- CreateIndex
CREATE INDEX "video_processing_jobs_pending_run_after_idx" ON "video_processing_jobs"("run_after", "id") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "video_processing_jobs_running_lease_until_idx" ON "video_processing_jobs"("lease_until") WHERE (status = 'RUNNING');

-- CreateIndex
CREATE INDEX "video_processing_jobs_video_id_created_at_idx" ON "video_processing_jobs"("video_id", "created_at");

-- AddForeignKey
ALTER TABLE "video_upload_sessions" ADD CONSTRAINT "video_upload_sessions_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_upload_sessions" ADD CONSTRAINT "video_upload_sessions_initiated_by_id_fkey" FOREIGN KEY ("initiated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_processing_jobs" ADD CONSTRAINT "video_processing_jobs_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_processing_jobs" ADD CONSTRAINT "video_processing_jobs_source_file_id_fkey" FOREIGN KEY ("source_file_id") REFERENCES "video_files"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_declared_byte_size_chk"
  CHECK (declared_byte_size BETWEEN 1 AND 2147483648);

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_part_count_chk"
  CHECK (part_count BETWEEN 1 AND 10000);

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_part_shape_chk"
  CHECK (
    declared_byte_size > (part_count - 1)::bigint * part_size_bytes
    AND declared_byte_size <= part_count::bigint * part_size_bytes
    AND (
      (
        part_count = 1
        AND part_size_bytes BETWEEN 1 AND 16777216
      )
      OR (
        part_count > 1
        AND part_size_bytes BETWEEN 5242880 AND 16777216
      )
    )
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_expires_chk"
  CHECK (expires_at > created_at);

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_fence_chk"
  CHECK (fence >= 0);

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_bucket_chk"
  CHECK (
    char_length(bucket) BETWEEN 1 AND 255
    AND strpos(bucket, ' ') = 0
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_storage_key_chk"
  CHECK (
    char_length(storage_key) BETWEEN 1 AND 1024
    AND strpos(storage_key, '..') = 0
    AND strpos(storage_key, '://') = 0
    AND left(storage_key, 1) <> '/'
    AND storage_key LIKE 'videos/%'
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_mime_chk"
  CHECK (mime_type ~ '^video/[a-z0-9][a-z0-9.+-]{0,126}$');

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_fingerprint_chk"
  CHECK (file_fingerprint ~ '^[0-9a-f]{64}$');

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_request_hash_chk"
  CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_idempotency_pair_chk"
  CHECK (
    (
      idempotency_key IS NULL
      AND request_hash IS NULL
    )
    OR (
      idempotency_key IS NOT NULL
      AND request_hash IS NOT NULL
    )
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_upload_id_chk"
  CHECK (
    (
      status IN ('OPEN', 'COMPLETING', 'COMPLETED')
      AND upload_id IS NOT NULL
      AND char_length(upload_id) BETWEEN 1 AND 1024
    )
    OR (
      status NOT IN ('OPEN', 'COMPLETING', 'COMPLETED')
      AND (
        upload_id IS NULL
        OR char_length(upload_id) BETWEEN 1 AND 1024
      )
    )
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_operation_lease_chk"
  CHECK (
    (
      status IN ('COMPLETING', 'ABORTING')
      AND operation_id IS NOT NULL
      AND lease_until IS NOT NULL
      AND lease_until > created_at
    )
    OR (
      status NOT IN ('COMPLETING', 'ABORTING')
      AND operation_id IS NULL
      AND lease_until IS NULL
    )
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_resolved_at_chk"
  CHECK (
    (
      status IN ('COMPLETED', 'ABORTED', 'EXPIRED', 'FAILED')
      AND resolved_at IS NOT NULL
      AND resolved_at >= created_at
    )
    OR (
      status IN ('INITIALIZING', 'OPEN', 'COMPLETING', 'ABORTING')
      AND resolved_at IS NULL
    )
  );

ALTER TABLE "video_upload_sessions"
  ADD CONSTRAINT "video_upload_sessions_error_code_chk"
  CHECK (
    (
      error_code IS NULL
    )
    OR (
      status IN ('ABORTED', 'EXPIRED', 'FAILED')
      AND error_code ~ '^[A-Z0-9_]{1,64}$'
    )
  );

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_attempts_chk"
  CHECK (
    attempts >= 0
    AND max_attempts BETWEEN 1 AND 10
    AND attempts <= max_attempts
  );

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_fence_chk"
  CHECK (fence >= 0);

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_permanent_chk"
  CHECK (permanent = false OR status = 'FAILED');

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_lease_chk"
  CHECK (
    (
      status = 'RUNNING'
      AND lease_until IS NOT NULL
      AND locked_by IS NOT NULL
      AND char_length(locked_by) BETWEEN 1 AND 128
      AND lease_until > created_at
    )
    OR (
      status <> 'RUNNING'
      AND lease_until IS NULL
      AND locked_by IS NULL
    )
  );

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_finished_at_chk"
  CHECK (
    (
      status IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
      AND finished_at IS NOT NULL
      AND finished_at >= created_at
    )
    OR (
      status IN ('PENDING', 'RUNNING')
      AND finished_at IS NULL
    )
  );

ALTER TABLE "video_processing_jobs"
  ADD CONSTRAINT "video_processing_jobs_error_code_chk"
  CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z0-9_]{1,64}$');

CREATE OR REPLACE FUNCTION video_upload_sessions_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  video_owner uuid;
  video_deleted timestamptz;
BEGIN
  SELECT owner_id, deleted_at
    INTO video_owner, video_deleted
  FROM videos
  WHERE id = NEW.video_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'video not found'
      USING ERRCODE = '23503';
  END IF;

  IF TG_OP = 'INSERT' AND video_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'deleted video cannot open an upload session'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.video_id IS DISTINCT FROM OLD.video_id
     AND video_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'deleted video cannot open an upload session'
      USING ERRCODE = '23514';
  END IF;

  IF video_owner IS DISTINCT FROM NEW.initiated_by_id THEN
    RAISE EXCEPTION 'upload session initiator must be the video owner'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_upload_sessions_owner_trg
BEFORE INSERT OR UPDATE OF video_id, initiated_by_id
ON video_upload_sessions
FOR EACH ROW
EXECUTE PROCEDURE video_upload_sessions_owner();

CREATE OR REPLACE FUNCTION video_processing_jobs_original()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  file_video uuid;
  file_kind video_file_kind;
BEGIN
  SELECT video_id, kind
    INTO file_video, file_kind
  FROM video_files
  WHERE id = NEW.source_file_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'source file not found'
      USING ERRCODE = '23503';
  END IF;

  IF file_video IS DISTINCT FROM NEW.video_id THEN
    RAISE EXCEPTION 'processing job source file must belong to the same video'
      USING ERRCODE = '23514';
  END IF;

  IF file_kind IS DISTINCT FROM 'ORIGINAL' THEN
    RAISE EXCEPTION 'processing job source file must be an original'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_processing_jobs_original_trg
BEFORE INSERT OR UPDATE OF video_id, source_file_id
ON video_processing_jobs
FOR EACH ROW
EXECUTE PROCEDURE video_processing_jobs_original();

CREATE OR REPLACE FUNCTION videos_processing_files()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.processing_status IS NOT DISTINCT FROM OLD.processing_status THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.processing_status = 'READY'
     AND NEW.processing_status = 'PROCESSING' THEN
    RAISE EXCEPTION 'ready video cannot return to processing'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.processing_status = 'PROCESSING' THEN
    PERFORM 1
    FROM video_files
    WHERE video_id = NEW.id
      AND kind = 'ORIGINAL'
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'processing requires an original file'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.processing_status = 'READY' THEN
    PERFORM 1
    FROM video_files
    WHERE video_id = NEW.id
      AND kind = 'RENDITION'
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ready requires rendition, thumbnail, and poster'
        USING ERRCODE = '23514';
    END IF;

    PERFORM 1
    FROM video_files
    WHERE video_id = NEW.id
      AND kind = 'THUMBNAIL'
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ready requires rendition, thumbnail, and poster'
        USING ERRCODE = '23514';
    END IF;

    PERFORM 1
    FROM video_files
    WHERE video_id = NEW.id
      AND kind = 'POSTER'
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ready requires rendition, thumbnail, and poster'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER videos_processing_files_trg
BEFORE INSERT OR UPDATE OF processing_status
ON videos
FOR EACH ROW
EXECUTE PROCEDURE videos_processing_files();
