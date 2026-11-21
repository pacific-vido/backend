-- Pacificvido MVP schema.
-- Base DDL from Prisma 7.10.1 migrate diff, offline, empty schema to prisma/schema.prisma.
-- CHECK constraints, three composite foreign keys, and triggers are appended
-- from docs/database-design.md. Prisma 7.10 cannot represent them.
-- This file has not been applied to any database.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "global_role" AS ENUM ('USER', 'MODERATOR', 'SUPER_ADMIN');

-- CreateEnum
CREATE TYPE "video_visibility" AS ENUM ('PRIVATE', 'UNLISTED', 'PUBLIC');

-- CreateEnum
CREATE TYPE "video_processing_status" AS ENUM ('UPLOADING', 'PROCESSING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "video_moderation_status" AS ENUM ('CLEAR', 'HIDDEN_FROM_FEED', 'PLAYBACK_BLOCKED');

-- CreateEnum
CREATE TYPE "video_file_kind" AS ENUM ('ORIGINAL', 'RENDITION', 'THUMBNAIL', 'POSTER');

-- CreateEnum
CREATE TYPE "room_member_role" AS ENUM ('VIEWER', 'EDITOR');

-- CreateEnum
CREATE TYPE "invitation_status" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "auth_token_type" AS ENUM ('EMAIL_VERIFICATION', 'PASSWORD_RESET', 'REFRESH');

-- CreateEnum
CREATE TYPE "playlist_visibility" AS ENUM ('PRIVATE', 'UNLISTED', 'PUBLIC');

-- CreateEnum
CREATE TYPE "moderation_action" AS ENUM ('HIDE_FROM_FEED', 'RESTORE_TO_FEED', 'BLOCK_PLAYBACK', 'UNBLOCK_PLAYBACK');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "email_verified_at" TIMESTAMPTZ(6),
    "password_hash" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "global_role" "global_role" NOT NULL DEFAULT 'USER',
    "disabled_at" TIMESTAMPTZ(6),
    "avatar_bucket" TEXT,
    "avatar_storage_key" TEXT,
    "avatar_mime_type" TEXT,
    "avatar_byte_size" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "token_type" "auth_token_type" NOT NULL,
    "family_id" UUID,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "videos" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "visibility" "video_visibility" NOT NULL DEFAULT 'PRIVATE',
    "processing_status" "video_processing_status" NOT NULL DEFAULT 'UPLOADING',
    "moderation_status" "video_moderation_status" NOT NULL DEFAULT 'CLEAR',
    "listed_in_feed" BOOLEAN NOT NULL DEFAULT false,
    "comments_enabled" BOOLEAN NOT NULL DEFAULT true,
    "published_at" TIMESTAMPTZ(6),
    "view_count" BIGINT NOT NULL DEFAULT 0,
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_files" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "kind" "video_file_kind" NOT NULL,
    "bucket" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "byte_size" BIGINT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "width_px" INTEGER,
    "height_px" INTEGER,
    "codec" TEXT,
    "duration_ms" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rooms" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_members" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "room_member_role" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_invitations" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "invited_by_id" UUID NOT NULL,
    "granted_role" "room_member_role" NOT NULL DEFAULT 'VIEWER',
    "status" "invitation_status" NOT NULL DEFAULT 'PENDING',
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "accepted_at" TIMESTAMPTZ(6),
    "accepted_by_id" UUID,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_videos" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "added_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "room_video_restrictions" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "room_video_restrictions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "playlists" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "room_id" UUID,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "visibility" "playlist_visibility" NOT NULL DEFAULT 'PRIVATE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "playlists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "playlist_videos" (
    "id" UUID NOT NULL,
    "playlist_id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "added_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "playlist_videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_comments" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "parent_id" UUID,
    "body" TEXT NOT NULL,
    "timecode_seconds" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(6),
    "hidden_at" TIMESTAMPTZ(6),
    "hidden_by_id" UUID,

    CONSTRAINT "video_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_bookmarks" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "timecode_seconds" INTEGER NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_bookmarks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_likes" (
    "user_id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_likes_pkey" PRIMARY KEY ("user_id","video_id")
);

-- CreateTable
CREATE TABLE "video_views" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_views_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_moderation_actions" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "action" "moderation_action" NOT NULL,
    "from_status" "video_moderation_status" NOT NULL,
    "to_status" "video_moderation_status" NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_moderation_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "auth_tokens_token_hash_key" ON "auth_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "auth_tokens_user_id_token_type_idx" ON "auth_tokens"("user_id", "token_type");

-- CreateIndex
CREATE INDEX "auth_tokens_refresh_family_idx" ON "auth_tokens"("family_id", "created_at") WHERE (token_type = 'REFRESH');

-- CreateIndex
CREATE UNIQUE INDEX "auth_tokens_one_active_refresh_key" ON "auth_tokens"("family_id") WHERE (token_type = 'REFRESH' AND used_at IS NULL AND revoked_at IS NULL);

-- CreateIndex
CREATE INDEX "videos_owner_id_idx" ON "videos"("owner_id");

-- CreateIndex
CREATE INDEX "videos_public_feed_idx" ON "videos"("published_at", "created_at", "id") WHERE (visibility = 'PUBLIC' AND processing_status = 'READY' AND listed_in_feed = true AND moderation_status = 'CLEAR' AND deleted_at IS NULL);

-- CreateIndex
CREATE INDEX "videos_deleted_idx" ON "videos"("deleted_at") WHERE (deleted_at IS NOT NULL);

-- CreateIndex
CREATE INDEX "video_files_video_id_kind_idx" ON "video_files"("video_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "video_files_bucket_storage_key_key" ON "video_files"("bucket", "storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "video_files_one_original_key" ON "video_files"("video_id") WHERE (kind = 'ORIGINAL');

-- CreateIndex
CREATE UNIQUE INDEX "video_files_one_thumbnail_key" ON "video_files"("video_id") WHERE (kind = 'THUMBNAIL');

-- CreateIndex
CREATE UNIQUE INDEX "video_files_one_poster_key" ON "video_files"("video_id") WHERE (kind = 'POSTER');

-- CreateIndex
CREATE INDEX "rooms_owner_id_idx" ON "rooms"("owner_id");

-- CreateIndex
CREATE INDEX "room_members_user_id_idx" ON "room_members"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_members_room_id_user_id_key" ON "room_members"("room_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_invitations_token_hash_key" ON "room_invitations"("token_hash");

-- CreateIndex
CREATE INDEX "room_invitations_room_id_idx" ON "room_invitations"("room_id");

-- CreateIndex
CREATE INDEX "room_invitations_email_idx" ON "room_invitations"("email");

-- CreateIndex
CREATE INDEX "room_invitations_invited_by_id_idx" ON "room_invitations"("invited_by_id");

-- CreateIndex
CREATE INDEX "room_invitations_accepted_by_id_idx" ON "room_invitations"("accepted_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_invitations_one_pending_key" ON "room_invitations"("room_id", "email") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "room_videos_video_id_idx" ON "room_videos"("video_id");

-- CreateIndex
CREATE INDEX "room_videos_added_by_id_idx" ON "room_videos"("added_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_videos_room_id_video_id_key" ON "room_videos"("room_id", "video_id");

-- CreateIndex
CREATE INDEX "room_video_restrictions_created_by_id_idx" ON "room_video_restrictions"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "room_video_restrictions_triple_key" ON "room_video_restrictions"("room_id", "video_id", "user_id");

-- CreateIndex
CREATE INDEX "playlists_owner_id_idx" ON "playlists"("owner_id");

-- CreateIndex
CREATE INDEX "playlists_room_id_idx" ON "playlists"("room_id");

-- CreateIndex
CREATE INDEX "playlist_videos_playlist_id_position_idx" ON "playlist_videos"("playlist_id", "position");

-- CreateIndex
CREATE INDEX "playlist_videos_video_id_idx" ON "playlist_videos"("video_id");

-- CreateIndex
CREATE INDEX "playlist_videos_added_by_id_idx" ON "playlist_videos"("added_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "playlist_videos_playlist_id_video_id_key" ON "playlist_videos"("playlist_id", "video_id");

-- CreateIndex
CREATE INDEX "video_comments_video_id_created_at_idx" ON "video_comments"("video_id", "created_at");

-- CreateIndex
CREATE INDEX "video_comments_visible_idx" ON "video_comments"("video_id", "created_at") WHERE (deleted_at IS NULL AND hidden_at IS NULL);

-- CreateIndex
CREATE INDEX "video_comments_parent_id_idx" ON "video_comments"("parent_id");

-- CreateIndex
CREATE INDEX "video_comments_author_id_idx" ON "video_comments"("author_id");

-- CreateIndex
CREATE INDEX "video_comments_hidden_by_id_idx" ON "video_comments"("hidden_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "video_comments_id_video_id_key" ON "video_comments"("id", "video_id");

-- CreateIndex
CREATE INDEX "video_bookmarks_user_id_created_at_idx" ON "video_bookmarks"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "video_bookmarks_user_id_video_id_idx" ON "video_bookmarks"("user_id", "video_id");

-- CreateIndex
CREATE INDEX "video_likes_video_id_idx" ON "video_likes"("video_id");

-- CreateIndex
CREATE INDEX "video_views_video_id_created_at_idx" ON "video_views"("video_id", "created_at");

-- CreateIndex
CREATE INDEX "video_views_user_id_video_id_created_at_idx" ON "video_views"("user_id", "video_id", "created_at");

-- CreateIndex
CREATE INDEX "video_moderation_actions_video_id_created_at_idx" ON "video_moderation_actions"("video_id", "created_at");

-- CreateIndex
CREATE INDEX "video_moderation_actions_actor_id_created_at_idx" ON "video_moderation_actions"("actor_id", "created_at");

-- AddForeignKey
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "videos" ADD CONSTRAINT "videos_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_files" ADD CONSTRAINT "video_files_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_invitations" ADD CONSTRAINT "room_invitations_accepted_by_id_fkey" FOREIGN KEY ("accepted_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_videos" ADD CONSTRAINT "room_videos_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_videos" ADD CONSTRAINT "room_videos_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_videos" ADD CONSTRAINT "room_videos_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "room_video_restrictions" ADD CONSTRAINT "room_video_restrictions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "playlists" ADD CONSTRAINT "playlists_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "playlists" ADD CONSTRAINT "playlists_room_id_fkey" FOREIGN KEY ("room_id") REFERENCES "rooms"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "playlist_videos" ADD CONSTRAINT "playlist_videos_playlist_id_fkey" FOREIGN KEY ("playlist_id") REFERENCES "playlists"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "playlist_videos" ADD CONSTRAINT "playlist_videos_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "playlist_videos" ADD CONSTRAINT "playlist_videos_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_comments" ADD CONSTRAINT "video_comments_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_comments" ADD CONSTRAINT "video_comments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_comments" ADD CONSTRAINT "video_comments_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "video_comments"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_comments" ADD CONSTRAINT "video_comments_hidden_by_id_fkey" FOREIGN KEY ("hidden_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_bookmarks" ADD CONSTRAINT "video_bookmarks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_bookmarks" ADD CONSTRAINT "video_bookmarks_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_likes" ADD CONSTRAINT "video_likes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_likes" ADD CONSTRAINT "video_likes_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_views" ADD CONSTRAINT "video_views_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_views" ADD CONSTRAINT "video_views_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_moderation_actions" ADD CONSTRAINT "video_moderation_actions_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "video_moderation_actions" ADD CONSTRAINT "video_moderation_actions_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- CHECK constraints. Names and predicates follow docs/database-design.md.
-- video_files_mime_chk is intentionally absent; video_files_kind_media_chk replaces it.
ALTER TABLE users
  ADD CONSTRAINT users_email_normalized_chk
  CHECK (
    email = lower(btrim(email))
    AND char_length(email) BETWEEN 3 AND 254
    AND position('@' IN email) > 0
  );

ALTER TABLE users
  ADD CONSTRAINT users_display_name_length_chk
  CHECK (char_length(display_name) BETWEEN 1 AND 60);

ALTER TABLE users
  ADD CONSTRAINT users_password_hash_length_chk
  CHECK (char_length(password_hash) BETWEEN 20 AND 500);

ALTER TABLE users
  ADD CONSTRAINT users_disabled_at_chk
  CHECK (disabled_at IS NULL OR disabled_at >= created_at);

ALTER TABLE users
  ADD CONSTRAINT users_avatar_chk
  CHECK (
    (
      avatar_bucket IS NULL
      AND avatar_storage_key IS NULL
      AND avatar_mime_type IS NULL
      AND avatar_byte_size IS NULL
    )
    OR (
      avatar_bucket IS NOT NULL
      AND avatar_storage_key IS NOT NULL
      AND avatar_mime_type IS NOT NULL
      AND avatar_byte_size IS NOT NULL
      AND avatar_mime_type LIKE 'image/%'
      AND avatar_byte_size >= 0
      AND char_length(avatar_storage_key) BETWEEN 1 AND 1024
      AND strpos(avatar_storage_key, '..') = 0
      AND strpos(avatar_storage_key, '://') = 0
      AND left(avatar_storage_key, 1) <> '/'
    )
  );

ALTER TABLE auth_tokens
  ADD CONSTRAINT auth_tokens_hash_chk
  CHECK (token_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE auth_tokens
  ADD CONSTRAINT auth_tokens_expiry_chk
  CHECK (expires_at > created_at);

ALTER TABLE auth_tokens
  ADD CONSTRAINT auth_tokens_used_at_chk
  CHECK (used_at IS NULL OR used_at >= created_at);

ALTER TABLE auth_tokens
  ADD CONSTRAINT auth_tokens_revoked_at_chk
  CHECK (revoked_at IS NULL OR revoked_at >= created_at);

ALTER TABLE auth_tokens
  ADD CONSTRAINT auth_tokens_type_shape_chk
  CHECK (
    (
      token_type = 'REFRESH'
      AND family_id IS NOT NULL
    )
    OR (
      token_type IN ('EMAIL_VERIFICATION', 'PASSWORD_RESET')
      AND family_id IS NULL
      AND revoked_at IS NULL
    )
  );

ALTER TABLE videos
  ADD CONSTRAINT videos_title_length_chk
  CHECK (char_length(title) BETWEEN 1 AND 200);

ALTER TABLE videos
  ADD CONSTRAINT videos_description_length_chk
  CHECK (char_length(description) BETWEEN 0 AND 5000);

ALTER TABLE videos
  ADD CONSTRAINT videos_view_count_chk
  CHECK (view_count >= 0);

ALTER TABLE videos
  ADD CONSTRAINT videos_deleted_at_chk
  CHECK (deleted_at IS NULL OR deleted_at >= created_at);

ALTER TABLE video_files
  ADD CONSTRAINT video_files_byte_size_chk
  CHECK (byte_size >= 0);

ALTER TABLE video_files
  ADD CONSTRAINT video_files_dimensions_chk
  CHECK (
    (width_px IS NULL AND height_px IS NULL)
    OR (width_px > 0 AND height_px > 0)
  );

ALTER TABLE video_files
  ADD CONSTRAINT video_files_kind_media_chk
  CHECK (
    (
      kind IN ('ORIGINAL', 'RENDITION')
      AND mime_type LIKE 'video/%'
      AND (duration_ms IS NULL OR duration_ms >= 0)
    )
    OR (
      kind IN ('THUMBNAIL', 'POSTER')
      AND mime_type LIKE 'image/%'
      AND duration_ms IS NULL
      AND codec IS NULL
    )
  );

ALTER TABLE video_files
  ADD CONSTRAINT video_files_storage_key_chk
  CHECK (
    char_length(storage_key) BETWEEN 1 AND 1024
    AND strpos(storage_key, '..') = 0
    AND strpos(storage_key, '://') = 0
    AND left(storage_key, 1) <> '/'
  );

ALTER TABLE rooms
  ADD CONSTRAINT rooms_title_length_chk
  CHECK (char_length(title) BETWEEN 1 AND 80);

ALTER TABLE rooms
  ADD CONSTRAINT rooms_description_length_chk
  CHECK (char_length(description) BETWEEN 0 AND 400);

ALTER TABLE room_invitations
  ADD CONSTRAINT room_invitations_email_normalized_chk
  CHECK (
    email = lower(btrim(email))
    AND char_length(email) BETWEEN 3 AND 254
    AND position('@' IN email) > 0
  );

ALTER TABLE room_invitations
  ADD CONSTRAINT room_invitations_hash_chk
  CHECK (token_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE room_invitations
  ADD CONSTRAINT room_invitations_expires_chk
  CHECK (expires_at > created_at);

ALTER TABLE room_invitations
  ADD CONSTRAINT room_invitations_status_chk
  CHECK (
    (
      status = 'PENDING'
      AND accepted_at IS NULL
      AND accepted_by_id IS NULL
      AND revoked_at IS NULL
    )
    OR (
      status = 'ACCEPTED'
      AND accepted_at IS NOT NULL
      AND accepted_by_id IS NOT NULL
      AND revoked_at IS NULL
    )
    OR (
      status = 'REVOKED'
      AND revoked_at IS NOT NULL
      AND (
        (accepted_at IS NULL AND accepted_by_id IS NULL)
        OR (accepted_at IS NOT NULL AND accepted_by_id IS NOT NULL)
      )
    )
    OR (
      status = 'EXPIRED'
      AND accepted_at IS NULL
      AND accepted_by_id IS NULL
      AND revoked_at IS NULL
    )
  );

ALTER TABLE playlists
  ADD CONSTRAINT playlists_title_length_chk
  CHECK (char_length(title) BETWEEN 1 AND 80);

ALTER TABLE playlists
  ADD CONSTRAINT playlists_description_length_chk
  CHECK (char_length(description) BETWEEN 0 AND 400);

ALTER TABLE playlists
  ADD CONSTRAINT playlists_room_visibility_chk
  CHECK (room_id IS NULL OR visibility = 'PRIVATE');

ALTER TABLE playlist_videos
  ADD CONSTRAINT playlist_videos_position_chk
  CHECK (position >= 0);

ALTER TABLE video_comments
  ADD CONSTRAINT video_comments_body_length_chk
  CHECK (char_length(body) BETWEEN 1 AND 4000);

ALTER TABLE video_comments
  ADD CONSTRAINT video_comments_timecode_chk
  CHECK (timecode_seconds IS NULL OR timecode_seconds >= 0);

ALTER TABLE video_comments
  ADD CONSTRAINT video_comments_deleted_at_chk
  CHECK (deleted_at IS NULL OR deleted_at >= created_at);

ALTER TABLE video_comments
  ADD CONSTRAINT video_comments_hidden_chk
  CHECK (
    (
      hidden_at IS NULL
      AND hidden_by_id IS NULL
    )
    OR (
      hidden_at IS NOT NULL
      AND hidden_by_id IS NOT NULL
      AND hidden_at >= created_at
    )
  );

ALTER TABLE video_bookmarks
  ADD CONSTRAINT video_bookmarks_timecode_chk
  CHECK (timecode_seconds >= 0);

ALTER TABLE video_bookmarks
  ADD CONSTRAINT video_bookmarks_note_chk
  CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000);

ALTER TABLE video_moderation_actions
  ADD CONSTRAINT video_moderation_actions_reason_chk
  CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 2000);

ALTER TABLE video_moderation_actions
  ADD CONSTRAINT video_moderation_actions_transition_chk
  CHECK (from_status <> to_status);

-- Composite foreign keys. Prisma cannot put one scalar in two relations.
-- UNIQUE targets room_members_room_id_user_id_key, room_videos_room_id_video_id_key,
-- and video_comments_id_video_id_key are created above.
ALTER TABLE room_video_restrictions
  ADD CONSTRAINT room_video_restrictions_member_fk
  FOREIGN KEY (room_id, user_id)
  REFERENCES room_members (room_id, user_id)
  MATCH SIMPLE
  ON DELETE CASCADE
  ON UPDATE RESTRICT;

ALTER TABLE room_video_restrictions
  ADD CONSTRAINT room_video_restrictions_placement_fk
  FOREIGN KEY (room_id, video_id)
  REFERENCES room_videos (room_id, video_id)
  MATCH SIMPLE
  ON DELETE CASCADE
  ON UPDATE RESTRICT;

ALTER TABLE video_comments
  ADD CONSTRAINT video_comments_parent_video_fk
  FOREIGN KEY (parent_id, video_id)
  REFERENCES video_comments (id, video_id)
  MATCH SIMPLE
  ON DELETE CASCADE
  ON UPDATE RESTRICT;

-- Trigger functions and triggers. Bodies are the normative SQL.
-- Row share locks in the functions are unchanged. DELETE statements below run only inside trigger functions.
CREATE OR REPLACE FUNCTION room_members_not_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM rooms
    WHERE id = NEW.room_id
      AND owner_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'room owner cannot be a room member'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER room_members_not_owner_trg
BEFORE INSERT OR UPDATE OF room_id, user_id
ON room_members
FOR EACH ROW
EXECUTE PROCEDURE room_members_not_owner();

CREATE OR REPLACE FUNCTION reject_owner_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'owner change is not supported'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER rooms_owner_immutable_trg
BEFORE UPDATE OF owner_id ON rooms
FOR EACH ROW
EXECUTE PROCEDURE reject_owner_change();

CREATE TRIGGER videos_owner_immutable_trg
BEFORE UPDATE OF owner_id ON videos
FOR EACH ROW
EXECUTE PROCEDURE reject_owner_change();

CREATE OR REPLACE FUNCTION videos_published_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.visibility = 'PUBLIC' THEN
      NEW.published_at := now();
    ELSIF NEW.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'published_at is set only when the video becomes PUBLIC'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.published_at IS NOT NULL
     AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'published_at is immutable once set'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.published_at IS NULL AND NEW.visibility = 'PUBLIC' THEN
    NEW.published_at := now();
  ELSIF NEW.published_at IS NOT NULL
        AND OLD.published_at IS NULL
        AND NEW.visibility <> 'PUBLIC' THEN
    RAISE EXCEPTION 'published_at is set only when the video becomes PUBLIC'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER videos_published_at_trg
BEFORE INSERT OR UPDATE OF visibility, published_at
ON videos
FOR EACH ROW
EXECUTE PROCEDURE videos_published_at();

CREATE OR REPLACE FUNCTION videos_deleted_at_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL
     AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'deleted video cannot be restored'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER videos_deleted_at_immutable_trg
BEFORE UPDATE OF deleted_at ON videos
FOR EACH ROW
EXECUTE PROCEDURE videos_deleted_at_immutable();

CREATE OR REPLACE FUNCTION videos_soft_delete_cleanup()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    DELETE FROM playlist_videos
    WHERE video_id = NEW.id;

    DELETE FROM room_videos
    WHERE video_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER videos_soft_delete_cleanup_trg
AFTER UPDATE OF deleted_at ON videos
FOR EACH ROW
EXECUTE PROCEDURE videos_soft_delete_cleanup();

CREATE OR REPLACE FUNCTION playlists_room_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.room_id IS DISTINCT FROM OLD.room_id THEN
    RAISE EXCEPTION 'playlist room_id is immutable'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER playlists_room_immutable_trg
BEFORE UPDATE OF room_id ON playlists
FOR EACH ROW
EXECUTE PROCEDURE playlists_room_immutable();

CREATE OR REPLACE FUNCTION playlist_videos_same_room()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  playlist_room uuid;
  video_deleted timestamptz;
BEGIN
  SELECT deleted_at
    INTO video_deleted
  FROM videos
  WHERE id = NEW.video_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'video not found'
      USING ERRCODE = '23503';
  END IF;

  IF video_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'deleted video cannot be added to a playlist'
      USING ERRCODE = '23514';
  END IF;

  SELECT room_id
    INTO playlist_room
  FROM playlists
  WHERE id = NEW.playlist_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'playlist not found'
      USING ERRCODE = '23503';
  END IF;

  IF playlist_room IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM room_videos
  WHERE room_id = playlist_room
    AND video_id = NEW.video_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'room playlist video must be placed in the same room'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER playlist_videos_same_room_trg
BEFORE INSERT OR UPDATE OF playlist_id, video_id
ON playlist_videos
FOR EACH ROW
EXECUTE PROCEDURE playlist_videos_same_room();

CREATE OR REPLACE FUNCTION room_videos_remove_playlist_items()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM playlist_videos AS item
  USING playlists AS playlist
  WHERE item.playlist_id = playlist.id
    AND playlist.room_id = OLD.room_id
    AND item.video_id = OLD.video_id;
  RETURN OLD;
END;
$$;

CREATE TRIGGER room_videos_remove_playlist_items_trg
AFTER DELETE ON room_videos
FOR EACH ROW
EXECUTE PROCEDURE room_videos_remove_playlist_items();

CREATE OR REPLACE FUNCTION room_videos_place_rules()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  video_owner uuid;
  video_deleted timestamptz;
  video_moderation video_moderation_status;
  room_owner uuid;
  member_role room_member_role;
BEGIN
  SELECT owner_id, deleted_at, moderation_status
    INTO video_owner, video_deleted, video_moderation
  FROM videos
  WHERE id = NEW.video_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'video not found'
      USING ERRCODE = '23503';
  END IF;

  IF video_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'deleted video cannot be placed in a room'
      USING ERRCODE = '23514';
  END IF;

  IF video_moderation = 'PLAYBACK_BLOCKED' THEN
    RAISE EXCEPTION 'blocked video cannot be placed in a room'
      USING ERRCODE = '23514';
  END IF;

  IF video_owner IS DISTINCT FROM NEW.added_by_id THEN
    RAISE EXCEPTION 'only the video owner can place the video'
      USING ERRCODE = '23514';
  END IF;

  SELECT owner_id
    INTO room_owner
  FROM rooms
  WHERE id = NEW.room_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'room not found'
      USING ERRCODE = '23503';
  END IF;

  IF room_owner = NEW.added_by_id THEN
    RETURN NEW;
  END IF;

  SELECT role
    INTO member_role
  FROM room_members
  WHERE room_id = NEW.room_id
    AND user_id = NEW.added_by_id
  FOR SHARE;

  IF member_role IS DISTINCT FROM 'EDITOR' THEN
    RAISE EXCEPTION 'only the room owner or an editor can place a video'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER room_videos_place_rules_trg
BEFORE INSERT OR UPDATE OF room_id, video_id, added_by_id
ON room_videos
FOR EACH ROW
EXECUTE PROCEDURE room_videos_place_rules();

CREATE OR REPLACE FUNCTION room_video_restrictions_owner_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  room_owner uuid;
BEGIN
  SELECT owner_id
    INTO room_owner
  FROM rooms
  WHERE id = NEW.room_id
  FOR SHARE;

  IF room_owner IS DISTINCT FROM NEW.created_by_id THEN
    RAISE EXCEPTION 'only the room owner can restrict a video'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER room_video_restrictions_owner_only_trg
BEFORE INSERT OR UPDATE OF room_id, created_by_id
ON room_video_restrictions
FOR EACH ROW
EXECUTE PROCEDURE room_video_restrictions_owner_only();

CREATE OR REPLACE FUNCTION video_comments_parent_rules()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_video uuid;
  parent_parent uuid;
  parent_deleted timestamptz;
  parent_hidden timestamptz;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION 'comment cannot reply to itself'
      USING ERRCODE = '23514';
  END IF;

  SELECT video_id, parent_id, deleted_at, hidden_at
    INTO parent_video, parent_parent, parent_deleted, parent_hidden
  FROM video_comments
  WHERE id = NEW.parent_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'parent comment not found'
      USING ERRCODE = '23503';
  END IF;

  IF parent_video IS DISTINCT FROM NEW.video_id THEN
    RAISE EXCEPTION 'parent comment must belong to the same video'
      USING ERRCODE = '23514';
  END IF;

  IF parent_parent IS NOT NULL THEN
    RAISE EXCEPTION 'only one reply level is allowed'
      USING ERRCODE = '23514';
  END IF;

  IF parent_deleted IS NOT NULL OR parent_hidden IS NOT NULL THEN
    RAISE EXCEPTION 'cannot reply to a removed comment'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_comments_parent_trg
BEFORE INSERT ON video_comments
FOR EACH ROW
EXECUTE PROCEDURE video_comments_parent_rules();

CREATE OR REPLACE FUNCTION video_comments_parent_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
    RAISE EXCEPTION 'comment parent is immutable'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER video_comments_parent_immutable_trg
BEFORE UPDATE OF parent_id ON video_comments
FOR EACH ROW
EXECUTE PROCEDURE video_comments_parent_immutable();

CREATE OR REPLACE FUNCTION video_comments_video_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.video_id IS DISTINCT FROM OLD.video_id THEN
    RAISE EXCEPTION 'comment cannot move between videos'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER video_comments_video_immutable_trg
BEFORE UPDATE OF video_id ON video_comments
FOR EACH ROW
EXECUTE PROCEDURE video_comments_video_immutable();

CREATE OR REPLACE FUNCTION video_comments_removal_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL
     AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'comment deletion cannot be cleared'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.hidden_at IS NOT NULL
     AND (NEW.hidden_at IS DISTINCT FROM OLD.hidden_at
          OR NEW.hidden_by_id IS DISTINCT FROM OLD.hidden_by_id) THEN
    RAISE EXCEPTION 'comment moderation hide cannot be cleared'
      USING ERRCODE = '23514';
  END IF;

  IF (OLD.deleted_at IS NOT NULL OR OLD.hidden_at IS NOT NULL)
     AND (NEW.body IS DISTINCT FROM OLD.body
          OR NEW.timecode_seconds IS DISTINCT FROM OLD.timecode_seconds) THEN
    RAISE EXCEPTION 'removed comment cannot be edited'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_comments_removal_immutable_trg
BEFORE UPDATE OF body, timecode_seconds, deleted_at, hidden_at, hidden_by_id
ON video_comments
FOR EACH ROW
EXECUTE PROCEDURE video_comments_removal_immutable();

CREATE OR REPLACE FUNCTION video_comments_hide_role()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  actor_role global_role;
BEGIN
  IF NEW.hidden_at IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.hidden_at IS NOT NULL
     AND NEW.hidden_by_id IS NOT DISTINCT FROM OLD.hidden_by_id THEN
    RETURN NEW;
  END IF;

  SELECT global_role
    INTO actor_role
  FROM users
  WHERE id = NEW.hidden_by_id
  FOR SHARE;

  IF actor_role IS NULL
     OR actor_role NOT IN ('MODERATOR', 'SUPER_ADMIN') THEN
    RAISE EXCEPTION 'only a moderator can hide a comment'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_comments_hide_role_trg
BEFORE INSERT OR UPDATE OF hidden_at, hidden_by_id
ON video_comments
FOR EACH ROW
EXECUTE PROCEDURE video_comments_hide_role();

CREATE OR REPLACE FUNCTION room_invitations_owner_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  room_owner uuid;
BEGIN
  SELECT owner_id
    INTO room_owner
  FROM rooms
  WHERE id = NEW.room_id
  FOR SHARE;

  IF room_owner IS DISTINCT FROM NEW.invited_by_id THEN
    RAISE EXCEPTION 'only the room owner can invite'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER room_invitations_owner_only_trg
BEFORE INSERT OR UPDATE OF room_id, invited_by_id
ON room_invitations
FOR EACH ROW
EXECUTE PROCEDURE room_invitations_owner_only();

CREATE OR REPLACE FUNCTION video_views_record_rules()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  video_owner uuid;
  video_deleted timestamptz;
  video_moderation video_moderation_status;
BEGIN
  IF NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'anonymous views are not recorded'
      USING ERRCODE = '23514';
  END IF;

  SELECT owner_id, deleted_at, moderation_status
    INTO video_owner, video_deleted, video_moderation
  FROM videos
  WHERE id = NEW.video_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'video not found'
      USING ERRCODE = '23503';
  END IF;

  IF video_owner = NEW.user_id THEN
    RAISE EXCEPTION 'owner views are not counted'
      USING ERRCODE = '23514';
  END IF;

  IF video_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'deleted video view is not counted'
      USING ERRCODE = '23514';
  END IF;

  IF video_moderation = 'PLAYBACK_BLOCKED' THEN
    RAISE EXCEPTION 'blocked video view is not counted'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER video_views_record_rules_trg
BEFORE INSERT ON video_views
FOR EACH ROW
EXECUTE PROCEDURE video_views_record_rules();
