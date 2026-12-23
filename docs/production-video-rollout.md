# Production video rollout

PV-VIDEO-008.7 prepared a controlled production path. PV-VIDEO-008.10 (Issue #6) extends code preparation to an explicit general queue scope. Neither task authorizes activation. Live production state was not queried in 008.10.

The owner decided not to keep a separate permanent staging platform. Local development and automatic tests stay on local PostgreSQL and `pacificvido-dev-videos`. The first real processing run, when the owner chooses to make it, uses the existing production API, the existing production PostgreSQL, the existing Railway service `video-worker-dev`, and the private bucket `pacificvido-prod-videos`. Remote-staging guards remain in the code. Their allowlist is still empty, and this stage does not create a staging database.

Three statuses stay separate:

| Status | Status of PV-VIDEO-008.10 |
| --- | --- |
| Code preparation | Code review and isolated verification required |
| General production processing | NOT ACTIVATED BY THIS TASK |
| General production end-to-end verification | NOT VERIFIED |

No production PostgreSQL statement, production R2 call, Railway change or deployment is authorized by 008.10. Merge may trigger autodeploy: separate owner approval is mandatory. An infrastructure-only deployment must remain off.

## Architecture

`NODE_ENV=production` is the image default. It does not open production processing.

The worker still ignores `backend/.env` (`ignoreEnvFile: true`) and never falls back to `DATABASE_URL`. The API and the worker are different processes. Both may point at the same production database and the same production bucket, but only through their own variables.

| Mode | Database | Bucket | Who turns it on |
| --- | --- | --- | --- |
| `local` | localhost, name contains `test`, not `prod`, different from `DATABASE_URL` | `pacificvido-dev-videos` | queue and pipeline confirms; `NODE_ENV=production` is refused |
| `remote-staging` | private `*.railway.internal:5432`, declared host/port/name, and an entry in `AGREED_STAGING_DATABASE_TARGETS` (still empty) | `pacificvido-dev-videos` | staging confirms plus the queue and pipeline confirms |
| `production` | private `*.railway.internal:5432`, declared host/port/name, Railway environment `production`, matching project id and worker service name | `pacificvido-prod-videos` | release token, production confirm, queue, pipeline, and an explicit canary or separately confirmed all scope |

A development bucket is refused in production mode. A production bucket is refused in local and staging modes. Automatic tests do not receive production credentials.

The worker pool is unchanged: at most 4 connections, 5 second connect timeout, 10 second idle timeout. The API pool is unchanged. Application code still does not construct its own `pg.Pool`.

`FFMPEG_THREADS=2` and the other worker timings below stay preliminary. They are not Accepted. `FFMPEG_THREADS` is not a container CPU cap. Railway's 32 vCPU / 32 GB ceiling is unchanged. The disk check runs for each job. A previous reading of about 24 GiB free does not cover a later job. The working worst-case recommendation remains 14 GiB. Do not load-test production.

## Release gate

`PRODUCTION_PROCESSING_RELEASED` stays `false` in source. That constant used to make every production request fail even when every other flag was set, so the owner could not open the path without another code change. The runtime gate is now `WORKER_PRODUCTION_RELEASE`. It is closed unless the value is exactly:

```text
WORKER_PRODUCTION_RELEASE=pacificvido-production-released
```

A normal deploy does not set that variable. Missing it, a partial configuration, or a wrong database target throws before the worker opens PostgreSQL. The constant remains the documented default and is not itself permission to process.

Production processing starts only when all of these are true together:

- `WORKER_PRODUCTION_RELEASE=pacificvido-production-released`
- `NODE_ENV=production`
- `WORKER_DATABASE_MODE=production`
- `WORKER_DATABASE_URL` set, and not taken from `DATABASE_URL`
- `WORKER_PRODUCTION_PROCESSING=on`
- `WORKER_PRODUCTION_CONFIRM=pacificvido-production-processing`
- `WORKER_PROCESSING_QUEUE=on` and `WORKER_QUEUE_CONFIRM=pacificvido-queue`
- `WORKER_PIPELINE=on` and `WORKER_PIPELINE_CONFIRM=pacificvido-pipeline`
- `R2_BUCKET=pacificvido-prod-videos` and the other four R2 variables
- declared host, port, and database name match the URL
- private Railway host, port 5432, not a public proxy
- `RAILWAY_ENVIRONMENT_NAME` and `WORKER_PRODUCTION_RAILWAY_ENVIRONMENT` are both `production`
- `RAILWAY_PROJECT_ID` matches `WORKER_PRODUCTION_RAILWAY_PROJECT_ID`
- `RAILWAY_SERVICE_NAME` matches `WORKER_PRODUCTION_RAILWAY_SERVICE`
- explicit `WORKER_PROCESSING_SCOPE=canary` with a user id and a video id or job id, OR `WORKER_PROCESSING_SCOPE=all` with its additional confirmation and no canary IDs
- `WORKER_ORPHAN_SWEEP=off`

`WORKER_PROCESSING_SCOPE=all` also requires `WORKER_GENERAL_PROCESSING_CONFIRM=pacificvido-general-processing`. Any populated worker canary UUID (including whitespace) is incompatible with all. Missing/invalid scope and partial confirmations fail closed. Neither mode grants API upload permissions.

## Production database target

Do not guess the private hostname from the public Railway URL. Do not use `DATABASE_PUBLIC_URL`, `rlwy.net`, or `railway.app` for the worker.

Confirm the target in the Railway dashboard, without copying the password into git or into this document:

1. Open the production PostgreSQL service. The owner must confirm its service name. The expected reference is `WORKER_DATABASE_URL=${{Postgres.DATABASE_URL}}` only if that service is actually named `Postgres`.
2. Read the private hostname, port, and database name from the service's private networking variables. The host must end with `.railway.internal` and the port must be `5432`.
3. On the worker service, read `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_PROJECT_ID`, and `RAILWAY_SERVICE_NAME`. Environment name must be `production`.
4. Set the declared variables to those values. The worker compares them with `WORKER_DATABASE_URL` and refuses a mismatch before connecting.
5. Run the read-only preflight below. It prints sanitized match/mismatch classes, scope and counts, not raw target identifiers. It does not print `DATABASE_URL`, passwords, emails, or tokens. PostgreSQL reads run in one `READ ONLY` transaction, so the database rejects a write if one is attempted. It also checks that the applied migrations match the three migrations in this repository, that no migration is failed, and that the upload and processing tables, triggers, and constraints exist.

One hostname is not identity. The preflight still has to confirm the declared Railway project/service identity matches and the schema is healthy. Leave `DATABASE_URL` unset on the worker. If it is set and names a different database than `WORKER_DATABASE_URL`, production mode refuses to start.

A separate PostgreSQL role for the worker is recommended and was not created. Review it before the first canary, then create it by hand if you want it. The worker needs to read and update processing jobs and videos, insert derivative `video_files`, and lock the owner row. It does not need permission to drop tables, alter schema, or manage roles. The API keeps its current role. Do not change production grants as part of reading this document.

## Production R2

Bucket `pacificvido-prod-videos` stays private. This stage does not change CORS, lifecycle, or objects.

Use a pair of credentials that can access only that bucket: one for the API and one for the worker. Do not reuse the development key. Do not use a Cloudflare account admin token. Do not commit either secret.

`HeadBucket` in the preflight proves the bucket is reachable. It does not prove `PutObject`, `GetObject`, or multipart permissions. The canary upload is the first check of those permissions, and it is manual.

### CORS for browser multipart upload

The browser sends `PUT` to a presigned UploadPart URL. The API signs `content-length`. The browser must be able to read `ETag` from that response. Complete and abort stay on the API. If production CORS is not set yet, apply this in the Cloudflare dashboard for `pacificvido-prod-videos` only:

```json
[
  {
    "AllowedOrigins": ["https://pacificvido.com"],
    "AllowedMethods": ["PUT", "HEAD"],
    "AllowedHeaders": ["content-length", "content-type"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

Do not add `*`. Do not add the development origin.

## Feature gates

### API uploads

`VIDEO_UPLOADS` is `off`, `canary`, or `enabled`. Production defaults to `off` even after R2 credentials are added. Authorization, profile, rooms, and administration keep working.

| Mode | Who can start or continue an upload |
| --- | --- |
| unset or `off` | nobody |
| `canary` | only `VIDEO_UPLOAD_CANARY_USER_ID`, a server user UUID |
| `enabled` | existing ownership rules, and only with `VIDEO_UPLOADS_CONFIRM=pacificvido-video-uploads` |

The id is the authenticated user id from the API session. A client email, `ownerId`, or header is not the allowlist. The same rule covers `POST /api/videos`, `POST /api/videos/:videoId/uploads`, part URLs, complete, session read, and resume. Abort of the caller's own session stays available so a reserved upload can be cancelled under the current ownership rules. A disabled user gets the same `403` with `Video uploads are disabled.` The response does not reveal who is on the allowlist.

`enabled` exists for a later decision. Do not set it for the first run.

### Upload sweeper

Connecting R2 does not start production reconciliation. The sweeper runs in production only when `UPLOAD_SWEEPER=on` and `UPLOAD_SWEEPER_CONFIRM=pacificvido-upload-sweeper`. In canary mode it collects only that user's sessions. It does not sweep every production session. With uploads off and no canary user id, it does not run.

### Worker canary

`WORKER_PROCESSING_SCOPE=canary` requires `WORKER_CANARY_USER_ID` and at least one of `WORKER_CANARY_VIDEO_ID` and `WORKER_CANARY_JOB_ID`. If both ids are set, the job must match both. The filter is inside the `SELECT` that runs before the `UPDATE` which increments `attempts` and `fence`. An empty scope claims nothing, and a production queue without a scope refuses to start before connecting.

In canary mode the worker does not claim, recover, cancel, or change attempts or fence on any other job. It does not run a global recovery. `WORKER_ORPHAN_SWEEP=on` is refused for the production bucket and for production mode, including during canary. No deferred/global orphan-sweep `DeleteObject` runs. The existing narrow per-attempt cleanup of confirmed unregistered derivatives is unchanged; it is not an authorization for a new deletion policy. A late `PutObject` from an old attempt is not automatically reconciled by this rollout. Originals and published derivatives remain protected.

### Worker general scope (code preparation only)

The runtime represents `all` separately from `canary` and the isolated local/staging path. No null/absent scope becomes general. The existing poll loop processes due, non-permanent PENDING jobs with attempts left, ordered by run_after and id, one at a time. SKIP LOCKED, lease, heartbeat, fencing, expiry recovery, owner/video/source validation and fenced publication are unchanged. Claim/recovery and direct job guard/lease/publication respect the selected scope. General mode does not create jobs, bypass upload completion, alter ownership, grant access, change quotas or introduce deletion. Future scheduled retry jobs are not claimed early.

## Railway variables

Do not paste real passwords or tokens. Leave values that are already correct. Changing a variable redeploys the service. It is not an instant stop.

### 1. Safe start, no processing

Deploy this code first with processing still off.

Backend API, in addition to the variables it already has:

```text
R2_ACCOUNT_ID=<production account>
R2_ACCESS_KEY_ID=<api key limited to pacificvido-prod-videos>
R2_SECRET_ACCESS_KEY=<api secret>
R2_BUCKET=pacificvido-prod-videos
R2_ENDPOINT=https://<production account>.r2.cloudflarestorage.com
VIDEO_UPLOADS=off
UPLOAD_SWEEPER=off
```

Worker:

```text
NODE_ENV=production
WORKER_PROCESSING_QUEUE=off
WORKER_PIPELINE=off
WORKER_PRODUCTION_PROCESSING=off
WORKER_ORPHAN_SWEEP=off
FFMPEG_THREADS=2
WORKER_CONCURRENCY=1
WORKER_LEASE_SECONDS=60
WORKER_HEARTBEAT_SECONDS=20
WORKER_MAX_ATTEMPTS=3
WORKER_POLL_INTERVAL_MS=1000
WORKER_SHUTDOWN_TIMEOUT_SECONDS=30
RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60
```

Do not set `WORKER_PRODUCTION_RELEASE`. Do not set `DATABASE_URL` on the worker. Image defaults already set FFmpeg paths, `VIDEO_TEMP_DIR`, `WORKER_LISTEN_HOST=0.0.0.0`, and `WORKER_PORT=3010`. Healthcheck stays `/live`.

### 2. Read-only preflight

Keep the queue, pipeline, release, uploads, and sweeper off. Add the confirmed identity and the same production R2 variables on the worker, then run the script. Do not turn processing on for this step.

```text
WORKER_DATABASE_MODE=production
WORKER_DATABASE_URL=${{<confirmed Postgres service>.DATABASE_URL}}
WORKER_PRODUCTION_DATABASE_HOST=<private host ending in .railway.internal>
WORKER_PRODUCTION_DATABASE_PORT=5432
WORKER_PRODUCTION_DATABASE_NAME=<database name>
WORKER_PRODUCTION_RAILWAY_ENVIRONMENT=production
WORKER_PRODUCTION_RAILWAY_PROJECT_ID=<same value as RAILWAY_PROJECT_ID>
WORKER_PRODUCTION_RAILWAY_SERVICE=<same value as RAILWAY_SERVICE_NAME>
R2_ACCOUNT_ID=<production account>
R2_ACCESS_KEY_ID=<worker key limited to pacificvido-prod-videos>
R2_SECRET_ACCESS_KEY=<worker secret>
R2_BUCKET=pacificvido-prod-videos
R2_ENDPOINT=https://<production account>.r2.cloudflarestorage.com
WORKER_PROCESSING_QUEUE=off
WORKER_PIPELINE=off
WORKER_PRODUCTION_PROCESSING=off
WORKER_ORPHAN_SWEEP=off
```

Command, from the worker image after this code is deployed:

```text
node dist/production-video-preflight.js
```

Exit 0 prints `preflight=ok`. Any critical mismatch exits 1. The script only reads. PostgreSQL work stays inside a `READ ONLY` transaction. It does not migrate, insert, update, delete, create an object, or scan the bucket. A failed check must be fixed before the canary. Existing RUNNING jobs are a stop condition before switching scope, even if their lease has expired. In canary mode, PENDING jobs outside the complete owner/video/job filter are critical. In general mode the preflight reports due and future expected PENDING counts separately and stops on unexpected pending metadata (attempts/permanent, video state, deleted/blocked/disabled owner, source identity/bucket/size/key). These DB-only counts are not proof that R2 object data is valid; the processor still validates each original and derivative. Active upload sessions are still checked independently of worker scope. With API uploads off, active uploads stop a general rollout; if a separately authorized API canary remains on, reflect its validated mode/UUID in the preflight environment without changing the API flags. Unknown scope or partial active worker flags stop preflight.

Synthetic preflight excerpt (not an actual production run):

```text
processing-scope=all
processing-authorized=false
queue=off
pipeline=off
jobs-running=0
jobs-pending=3
jobs-pending-due=2
jobs-pending-future=1
jobs-pending-unexpected=0
preflight=ok
```

An unexpected pending count or any running count above zero makes exit code 1. An idle preflight may be OK when authorization is false; that does not authorize activation.

### 3. Canary processing

Use this only after the preflight is clean, a backup exists or the owner has written down that they accept the risk, and the canary upload has created exactly one `PENDING` job. Put that video id and job id here. Keep orphan sweep off.

API:

```text
VIDEO_UPLOADS=canary
VIDEO_UPLOAD_CANARY_USER_ID=<test user uuid>
UPLOAD_SWEEPER=on
UPLOAD_SWEEPER_CONFIRM=pacificvido-upload-sweeper
```

Worker, plus the preflight identity and R2 block:

```text
WORKER_PRODUCTION_RELEASE=pacificvido-production-released
WORKER_PRODUCTION_PROCESSING=on
WORKER_PRODUCTION_CONFIRM=pacificvido-production-processing
WORKER_PROCESSING_QUEUE=on
WORKER_QUEUE_CONFIRM=pacificvido-queue
WORKER_PIPELINE=on
WORKER_PIPELINE_CONFIRM=pacificvido-pipeline
WORKER_PROCESSING_SCOPE=canary
WORKER_GENERAL_PROCESSING_CONFIRM=
WORKER_CANARY_USER_ID=<same test user uuid>
WORKER_CANARY_VIDEO_ID=<canary video uuid>
WORKER_CANARY_JOB_ID=<canary job uuid>
WORKER_ORPHAN_SWEEP=off
```

`GET /ready` may become 200 only when PostgreSQL, R2, FFmpeg, FFprobe, the temp disk, and this configuration all answer. Until then it stays 503 and `processingReady` is false. Do not point the Railway healthcheck at `/ready` during this rollout. `/live` stays the healthcheck. `/api/health` on the API is unchanged.

### 4. General processing — later, separately approved

Do not execute during Development or QA. First satisfy the release gates below, obtain explicit owner approval of merge/deploy, verify the deployed revision, and separately authorize read-only preflight and activation. Pause the old worker and wait for it to drain. Ensure there is exactly one worker replica, no old canary process still running, and no unexplained RUNNING jobs. Do not reset leases, attempts, jobs or fences manually. If a stopped worker leaves an expired RUNNING job, record it and use a separately approved scoped canary recovery before a clean transition; stop for any unexpired lease or uncertain publication.

Prepare with queue/pipeline/production processing off and release unset. In the worker only, replace the scope portion of block 3 with:
```text
WORKER_PROCESSING_SCOPE=all
WORKER_GENERAL_PROCESSING_CONFIRM=pacificvido-general-processing
WORKER_CANARY_USER_ID=
WORKER_CANARY_VIDEO_ID=
WORKER_CANARY_JOB_ID=
WORKER_ORPHAN_SWEEP=off
```
All block 3 production confirmations, private target and R2 identity checks remain mandatory for activation. Run authorized read-only preflight with the intended scope while off, review expected backlog and capacity. Do not enable `VIDEO_UPLOADS=enabled` or change API upload/sweeper flags as part of worker activation. Once separately approved, set the complete activation flags together and start only the intended worker. Old images deliberately reject all; never compensate by setting NODE_ENV=development or dropping guards. If any version/flag/lease ambiguity remains, stop. Observe the first jobs one at a time and monitor queue age, attempts/failures, READY plus all three derivatives, original retention, CPU, RSS/RAM, free temp disk and logs. Stop on unexpected state changes, wrong bucket/object metadata, repeated retries, lease loss, stalled progress, readiness failure, resource pressure or unexplained concurrent workers. No production load test.

### 5. Emergency stop

API:

```text
VIDEO_UPLOADS=off
UPLOAD_SWEEPER=off
```

Worker:

```text
WORKER_PROCESSING_QUEUE=off
WORKER_PIPELINE=off
WORKER_PRODUCTION_PROCESSING=off
WORKER_ORPHAN_SWEEP=off
```

Unset `WORKER_PRODUCTION_RELEASE` and `WORKER_GENERAL_PROCESSING_CONFIRM`, and clear worker scope/canary IDs as well. With this set, the worker listens and does not open the queue. Validated locally: queue startup is `off`, the pipeline is `off`, and the orphan sweeper is disabled.

Railway applies variable changes by redeploying. That is not an instant stop. To stop processing immediately, stop or pause the `video-worker-dev` service in Railway. Leave the backend API running. An in-flight encode is aborted on `SIGTERM` within the 30 second shutdown timeout, which is under the 60 second drain. A publication that was not committed does not publish on a stale fence or an expired lease. The job stays `RUNNING` until the lease expires and is recovered only within the subsequently authorized scope: the same targeted job in canary, or all expired eligible jobs in general after separate approval. `ORIGINAL` is not deleted. Finished `VideoFile` rows are not deleted. Original quota is not released.

## First production smoke test

Do not run this until the preflight exits 0. Do not use a real user's personal video. Do not create a public video.

### A. Preflight

1. Confirm the production database target as above.
2. Read the preflight counts for videos, jobs, and upload sessions.
3. Confirm there is no `RUNNING` job and no unexpected `PENDING` job.
4. Confirm `r2-head=ok` for `pacificvido-prod-videos`.
5. Confirm a current backup, or write down that you accept running without one.
6. Confirm the worker queue is off.
7. Confirm `WORKER_ORPHAN_SWEEP=off` and `UPLOAD_SWEEPER=off` until the canary block above.

### B. Canary upload

1. Choose a dedicated test user. Copy that user's UUID from the database or an admin response you already trust. Do not take it from the browser as an allowlist.
2. Set API `VIDEO_UPLOADS=canary` for that UUID. Leave the worker queue off.
3. Prepare a synthetic video of 5–10 seconds. No personal footage.
4. Create a `PRIVATE` video with the existing HTTP API as that user.
5. Create the upload session, take the presigned URL, upload the original directly to R2, and complete.
6. Expect one `ORIGINAL` row, one `PENDING` job, and `Video.processingStatus=PROCESSING`.

### C. Canary processing

1. Copy the video UUID and the job UUID.
2. Set the worker canary scope to that pair only.
3. Set `WORKER_PRODUCTION_RELEASE` in a separate change from the queue flags if you want a last look at the config before processing starts.
4. Set the queue and pipeline flags from block 3.
5. `GET /ready` on the worker should show `processingReady: true` only after PostgreSQL, R2, FFmpeg, FFprobe, disk, and the canary config all succeed.
6. Wait for this job only. Stop the worker service if it runs longer than a few minutes on a 5–10 second file.
7. Expect the job `SUCCEEDED` and the video `READY`.
8. Expect four `VideoFile` rows: `ORIGINAL`, `RENDITION`, `THUMBNAIL`, `POSTER`, with the keys from the storage key factory and no duplicates.
9. Compare worker CPU, RAM, disk, and logs. Logs must not contain the database URL or R2 secrets.
10. Compare the preflight counts. Other jobs must be unchanged.

### D. After the test

Set API uploads back to `off` and the worker queue, pipeline, production processing, and orphan sweep back to `off`. Unset the release token. Do not switch the worker to all as part of the canary smoke test.

Keep the test video private for a later Playback API check. Do not delete it with SQL. Do not bulk-delete the production bucket. When a delete API exists, delete that video through it. Physical removal of soft-deleted videos after 30 days is not implemented.

## Rollback

Stop/pause the worker first; a variable update is not immediate. Set the safe/off flags and unset confirms. To return to canary, keep processing off while replacing all with the exact canary IDs, remove the general confirmation, account for any outstanding leases, then perform separately authorized preflight and scoped activation. Never run both worker scopes concurrently during a rollout. Closing uploads independently stops new uploads. It does not undo a committed `READY` video or remove R2 objects. There is no global orphan deletion in this rollout. A `CANCELLED` job can still leave `Video.processingStatus=PROCESSING`. `ABORT_OBJECT_REMAINS` can leave `ORIGINAL` and `FAILED` with no processing job. There is no Retry Processing API, so do not invent a new job for an old `FAILED` video by hand.

## Monitoring

Watch `/live` (200 while the process is up), `/ready` (`processingReady` only in an authorized canary or general scope with live dependencies), Railway CPU, RAM, disk, and the worker log. Disk is checked per job. Do not treat one free-space reading as a standing guarantee.

## Before a general production release

All of the following are still open. None of them is done by this stage:

- First scoped production canary evidence must be reviewed; its live status was not checked by this task.
- Independent QA of the final 008.9 and 008.10 revisions, real isolated development R2 multi-job pipeline evidence, and known lifecycle/security gaps adjudicated by the owner.
- Production backup/restore evidence or a new explicit owner risk decision for general processing. Prior canary-only risk approval does not authorize general release.
- General processing is implemented behind an additional confirmation, not activated or production-verified by this task. Owner-approved merge, deployment, fresh read-only preflight and separate activation are required.
- `VIDEO_UPLOADS=enabled` is not the default and was not turned on.
- Retry Processing API does not exist.
- A `CANCELLED` job may leave the video in `PROCESSING`.
- `ABORT_OBJECT_REMAINS` is unchanged.
- Destructive orphan deletion stays off. A late upload of an old attempt is not cleaned up automatically.
- Soft-deleted videos are not physically removed after 30 days.
- Playback API and the storefront upload flow are not in this stage.
- The worker database role above was not created.
- Encode threads, lease, heartbeat, and the 14 GiB disk recommendation are still preliminary.
- The private hostname, port, and database name are unconfirmed until the owner fills them in from the dashboard.
