# Railway video worker — deployment runbook

PV-VIDEO-008.6, 2026-12-15. This is the owner's checklist. It does not deploy anything. Production processing is not activated. `railway.json` of the API service stays as it is.

PV-VIDEO-008.5 built `Dockerfile.worker` and started service `video-worker-dev` from `pacific-vido/backend`, branch `main`. Railway Pro, one replica, no public domain. InfrastructureReady is true. ProcessingReady is false. The queue is off.

Confirmed inside that container: Debian, FFmpeg 5.1.9, FFprobe 5.1.9, libx264, AAC, libwebp, ephemeral disk 25 GiB with about 24 GiB free, idle RAM about 90 MiB, idle CPU about 0. `FFMPEG_THREADS=2`, `WORKER_CONCURRENCY=1`, `PORT=3010`, healthcheck `/live`. The plan ceiling is 32 vCPU / 32 GB RAM. The service was not resized to that ceiling. A manual smoke test wrote a 5-second 1280×720 H.264/AAC MP4 of 1.7 MB and a WebP thumbnail of 2.9 KB. That smoke test did not run the application encode plan, process runner, or media validation.

008.6 did not rebuild the image and did not change Railway. The staging guards in this repository are not in the running container until the owner deploys a new build. The agreed staging database list is empty, so the first application job is not allowed yet.

CPU, RAM and the 14 GiB temporary-disk figure below are preliminary. They are not Accepted limits.

## What Railway will and will not read

The API service is an existing Config as Code service. It reads `railway.json` from the repository root and overrides the dashboard for that deployment. Do not rename `railway.worker.json` to `railway.json` or `railway.toml`. Either name would be picked up by the API service.

Railway's current documentation says Config as Code is deprecated. Existing files continue to work for services that already use them until 2027-01-01. New services cannot opt into Config as Code. A new Worker service therefore will not automatically read `railway.worker.json`. Copy the values into the service settings by hand, or, if the dashboard still offers a config-file path for that service, set the path to `railway.worker.json` and confirm the deployment details page shows that file rather than `railway.json`.

Do not add `.railway/railway.ts` and run `railway config apply` as part of this checklist. Infrastructure as Code plans the whole project. Applying it can change the API service. That file was intentionally not created.

## Values to copy

From `railway.worker.json`:

| Setting | Value |
| --- | --- |
| Builder | Dockerfile |
| Dockerfile path | `Dockerfile.worker` |
| Start command | `node dist/worker.js` |
| Healthcheck path | `/live` |
| Healthcheck timeout | 30 seconds |
| Overlap | 60 seconds |
| Draining | 60 seconds |
| Restart | on failure, at most 10 retries |

Set these in the dashboard. They are not in the JSON file because the public schema does not carry them, or because a guessed region would be wrong:

| Setting | Preliminary value |
| --- | --- |
| Replicas | 1 |
| vCPU | 2 |
| RAM | 2 GiB |
| Public domain | none |
| Volume | none, if the plan's ephemeral disk covers the table below |

`WORKER_SHUTDOWN_TIMEOUT_SECONDS` stays 30. Draining stays 60, so the process can leave before Railway sends SIGKILL. If draining is ever lowered to 30 or less, the process refuses to start when `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` is present. Replica count 1 does not prevent two processes overlapping during a deploy. Lease, fence and attempt keys still apply.

## Disk

One attempt for a 2 GiB, 60-minute input needs about 12.4 GiB at peak and a 14 GiB recommendation. The figure reserves the original, the encode abort limit (1.25 times the 8 Mbps + 128 kbps ceiling, plus 1 MiB), a second copy of that limit for Fast Start, 8 MiB for images and 1 GiB of slack. It was not measured with a one-hour file.

Railway's published ephemeral disk, checked 2026-12-15 against the pricing and deployments docs:

| Plan | Ephemeral disk | Enough for 14 GiB? |
| --- | --- | --- |
| Free, Trial | 1 GB | no |
| Hobby, Pro | 100 GB | yes, with a large margin |

The 008.5 container reported 25 GiB of ephemeral disk, about 24 GiB free. That measured size covers the preliminary 14 GiB peak. It is smaller than the 100 GB figure in Railway's plan description, so the measured 25 GiB is the number to use.

Prefer ephemeral storage on Hobby or Pro. The Worker does not need local files after the attempt finishes. PostgreSQL and R2 keep the durable data. A volume was not added. A volume also forces a short downtime on redeploy, and replicas cannot be used with a volume.

If the project is on Free or Trial, do not start the real pipeline on that service. Either move the Worker project to a paid plan, or do not accept the current 2 GiB / 60-minute input on that service. A Hobby volume defaults to 5 GB, which is still below 14 GiB, and resizing it is a separate purchase. This runbook does not change the plan.

2 vCPU and 2 GiB RAM fit a Hobby or Pro service and do not fit the Free plan (1 vCPU, 0.5 GB RAM). They are a starting point, not a measured capacity.

## Steps the owner runs

1. Open the Railway project that already runs the API. Write down the plan name, the per-service CPU and RAM caps, and the ephemeral disk. Stop if the plan is unknown. Do not change the API service.
2. Compare the plan with the table above. A Free or Trial ephemeral disk cannot hold the preliminary worst case.
3. Create a new empty service in a development environment. Do not generate a public domain. Do not attach a volume yet.
4. Connect the same repository and branch the API uses. Set the root to this backend directory if the repository contains more than the API.
5. Set the builder to Dockerfile and the Dockerfile path to `Dockerfile.worker`. Confirm the API service still shows Railpack and `railway.json`.
6. If the new service accepts a config path, point it at `railway.worker.json`. If it does not, enter the start command, `/live`, the 30-second healthcheck timeout, overlap 60 and draining 60 by hand.
7. Set variables on the Worker service only. Do not paste production database URLs or production R2 keys. The Worker does not read `backend/.env`.

   First boot, queue off:

   ```text
   NODE_ENV=production
   WORKER_PROCESSING_QUEUE=off
   WORKER_PIPELINE=off
   WORKER_ORPHAN_SWEEP=off
   FFMPEG_THREADS=2
   WORKER_CONCURRENCY=1
   WORKER_SHUTDOWN_TIMEOUT_SECONDS=30
   ```

   `FFMPEG_PATH`, `FFPROBE_PATH`, `VIDEO_TEMP_DIR`, `WORKER_LISTEN_HOST` and `WORKER_PORT` already have defaults inside the image (`/usr/bin/ffmpeg`, `/usr/bin/ffprobe`, `/tmp/pacificvido-worker`, `0.0.0.0`, `3010`). Override `VIDEO_TEMP_DIR` only if a volume is mounted later. The image default `NODE_ENV=production` keeps the development pipeline off. It does not enable production processing.

8. Attach the API's private network only if this first boot needs nothing from it. With the queue off, the process does not open PostgreSQL.
9. Do not point this service at production PostgreSQL. A remote database is not accepted by the local test-database guard. The word `test` or `dev` in a remote database name is not enough. Staging uses the separate mode in the next section, a private Railway host, and an allowlist entry that is still empty.
10. For a later development pipeline, set the five R2 variables to `pacificvido-dev-videos` only. Do not use the production bucket.
11. Deploy once with the queue off. The healthcheck is `/live`. Do not set the deployment healthcheck to `/ready`: in this mode it returns HTTP 503 on purpose. `/ready` may be opened by hand. `infrastructureReady` can be true while `processingReady` stays false. The body has no credentials, database URL, storage keys, temp paths or video ids. `/api/health` belongs to the API and was not changed.
12. The 008.5 image build already confirmed libx264, AAC, libwebp, the MP4 muxer, the mov and matroska demuxers, and the scale, fps and format filters. Debian FFmpeg is 5.1.9, not the local 9.1. After the next image build, run the application check in the Railway shell. It does not open PostgreSQL or R2:

    ```text
    node dist/ffmpeg-runtime-verify.js
    ```

    A local run on FFmpeg 9.1 does not replace this. Do not upgrade the Debian FFmpeg package to match 9.1.
13. Do not send SIGTERM to the main worker. After the next image build, run a separate exercise. It refuses port 3010 and the worker temp directory, starts its own process, and signals only that child:

    ```text
    node dist/worker-shutdown-check.js
    ```

    Pass lines are `sigterm`, `process-group`, `cleanup` and `child-environment`. The main service is not the subject.
14. Idle CPU, RAM and the 25 GiB ephemeral disk were recorded in 008.5. They do not represent an application encode. 2 vCPU and 2 GiB remain the preliminary starting point.
15. Do not enable the pipeline by setting `NODE_ENV=development` on Railway. The image default `NODE_ENV=production` stays. Staging is the remote mode below, not the local database guard. Do not turn the queue on until the allowlist contains the staging identity and the checks in steps 12 and 13 have passed on the new image.
16. Leave orphan deletion off. A later staging run can set `WORKER_ORPHAN_SWEEP=on` and `WORKER_ORPHAN_SWEEP_CONFIRM=pacificvido-orphan-sweep` only with bucket `pacificvido-dev-videos`. The sweeper deletes derivative keys after the grace period. It does not delete originals and it does not free original quota.
17. To stop processing, set `WORKER_PIPELINE=off` and `WORKER_PROCESSING_QUEUE=off`. The process keeps listening and does not open PostgreSQL. In-flight work is aborted. A job whose publication was not confirmed stays `RUNNING` until the lease expires. Do not delete R2 objects by hand from the Railway shell.

## Three modes

| | Local integration | Remote staging | Production processing |
| --- | --- | --- | --- |
| Where | developer machine | Railway worker, after a reviewed allowlist entry | existing production API, PostgreSQL, and `video-worker-dev`, only after the owner follows the runbook |
| `WORKER_DATABASE_MODE` | unset or `local` | `remote-staging` | `production`, still closed without the release token |
| Database | localhost, name contains `test`, not `prod` | private `*.railway.internal:5432`, declared host/port/name, allowlist | same private shape, declared host/port/name, Railway environment `production` |
| Extra confirms | queue and pipeline | those, plus `pacificvido-remote-staging` and `pacificvido-staging-isolated` | release token, `pacificvido-production-processing`, and explicit canary or all scope (all additionally needs `pacificvido-general-processing` and empty worker canary IDs) |
| `NODE_ENV` | not `production` | image default `production` is allowed when every staging flag is set | `production` is required and is not sufficient |
| Bucket | `pacificvido-dev-videos` | `pacificvido-dev-videos` | `pacificvido-prod-videos` only |
| Queue off | no connection | no connection | no connection |

`PRODUCTION_PROCESSING_RELEASED` stays `false` in source. The runtime gate is `WORKER_PRODUCTION_RELEASE`, and a deploy does not set it. `WORKER_PRODUCTION_PROCESSING=on` or `R2_BUCKET=pacificvido-prod-videos` without the full production checklist still refuses to start. Staging does not remove that gate. The owner is not keeping a separate permanent staging platform. The production runbook is [production-video-rollout.md](production-video-rollout.md). General production processing is not activated or verified by PV-VIDEO-008.10. Actual production state was not queried.

## PostgreSQL private network

The staging path below is unused. The owner decided not to create a permanent staging database. This repository does not create one and does not connect to production.

The API keeps its own reference:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
```

The worker uses a different variable and a different plugin:

```text
WORKER_DATABASE_URL=${{<staging-postgres-service>.DATABASE_URL}}
```

Do not copy the API `DATABASE_URL` onto the worker. Leave `DATABASE_URL` unset on the worker. If it is set and names the same host, port and database as `WORKER_DATABASE_URL`, staging refuses to start.

Use the private URL. The host ends with `.railway.internal` and the port is 5432. `DATABASE_PUBLIC_URL` and a host containing `rlwy.net` or `railway.app` are refused. Reference variables are the way to pass the URL. Do not paste the password into the repository.

Also set the declared identity to the same host, port and database name, without the user or password:

```text
WORKER_STAGING_DATABASE_HOST=<private host>
WORKER_STAGING_DATABASE_PORT=5432
WORKER_STAGING_DATABASE_NAME=<database name>
```

Then add that exact host, port and name to `AGREED_STAGING_DATABASE_TARGETS` in a reviewed change. Until that list has the entry, the worker refuses the URL.

The queue adapter opens at most 4 connections, waits 5 seconds to connect and drops idle connections after 10 seconds. The API pool is unchanged. A safe check that does not print the URL:

```text
node dist/database-ping.js
```

Exit 0 and `postgres=not-requested` means the queue is off and nothing was opened. Exit 0 and `postgres=reachable` means `SELECT 1` succeeded. Exit 1 means the database did not answer. Exit 2 means a guard refused the URL before connect. If PostgreSQL is down at worker start, the process still listens, logs only the error name, and `/ready` stays 503. Polling backs off.

Do not run this check against the production database.

## Worker variables

Infrastructure mode, which is the current Railway service:

```text
NODE_ENV=production
WORKER_PROCESSING_QUEUE=off
WORKER_PIPELINE=off
WORKER_ORPHAN_SWEEP=off
WORKER_PRODUCTION_PROCESSING=off
FFMPEG_THREADS=2
WORKER_CONCURRENCY=1
PORT=3010
```

Image defaults already set `FFMPEG_PATH=/usr/bin/ffmpeg`, `FFPROBE_PATH=/usr/bin/ffprobe`, `VIDEO_TEMP_DIR=/tmp/pacificvido-worker`, `WORKER_LISTEN_HOST=0.0.0.0` and `WORKER_PORT=3010`. Do not set the API `DATABASE_URL`, `JWT_SECRET` or SMTP variables on the worker.

Future staging, only after the allowlist entry and a new image:

```text
NODE_ENV=production
WORKER_DATABASE_MODE=remote-staging
WORKER_STAGING_CONFIRM=pacificvido-remote-staging
WORKER_STAGING_ISOLATION_CONFIRM=pacificvido-staging-isolated
WORKER_STAGING_DATABASE_HOST=<private host>
WORKER_STAGING_DATABASE_PORT=5432
WORKER_STAGING_DATABASE_NAME=<database name>
WORKER_DATABASE_URL=${{<staging-postgres-service>.DATABASE_URL}}
WORKER_PROCESSING_QUEUE=on
WORKER_QUEUE_CONFIRM=pacificvido-queue
WORKER_PIPELINE=on
WORKER_PIPELINE_CONFIRM=pacificvido-pipeline
R2_ACCOUNT_ID=<development account>
R2_ACCESS_KEY_ID=<development key>
R2_SECRET_ACCESS_KEY=<development secret>
R2_BUCKET=pacificvido-dev-videos
R2_ENDPOINT=https://<development account>.r2.cloudflarestorage.com
WORKER_ORPHAN_SWEEP=off
WORKER_PRODUCTION_PROCESSING=off
```

`/ready` is HTTP 200 only when FFmpeg, the temp directory, free disk, `SELECT 1` and `HeadBucket` on `pacificvido-dev-videos` all succeed. Any miss stays 503. Switch the deployment healthcheck from `/live` to `/ready` only when this mode is the one you intend to run.

## API variables

The API service is separate. It already has:

```text
NODE_ENV
PORT
DATABASE_URL=${{Postgres.DATABASE_URL}}
FRONTEND_URL
EMAIL_FROM
EMAIL_PROVIDER
SMTP_HOST
SMTP_PORT
SMTP_USER
SMTP_PASSWORD
JWT_SECRET
```

R2 on the API is all five or none. A production API uses `R2_BUCKET=pacificvido-prod-videos`. Prefer a separate key pair for the worker, limited to that same bucket. Staging must not point `WORKER_DATABASE_URL` at the API database. Production uses its own `WORKER_DATABASE_URL` reference to the confirmed production Postgres service. It does not read the API `DATABASE_URL` as a fallback. Leave `DATABASE_URL` unset on the worker. Upload flags are in [production-video-rollout.md](production-video-rollout.md).

## Production configuration

Prepared, not activated. The variable blocks, the read-only preflight, the canary/general scope, and the emergency stop are in [production-video-rollout.md](production-video-rollout.md). Setting the production flags without `WORKER_PRODUCTION_RELEASE=pacificvido-production-released` still refuses to start before connecting. Never deploy active flags without independent QA, explicit owner release approval and that runbook's clean preflight. Stop/drain the old worker before switching scopes; keep one replica, no mixed canary/all deployments, retain lease/fence and monitor resources. See the general-processing release gates in the runbook.

## Not yet allowed

Do not point this worker at production PostgreSQL or `pacificvido-prod-videos` until the owner follows [production-video-rollout.md](production-video-rollout.md). Do not send SIGTERM to the main worker from a shell script. Do not create a staging database from this repository. The owner is not adding a permanent staging platform.

The Railway FFmpeg and SIGTERM checks from PV-VIDEO-008.5 already passed. They are not a production processing run. The first application video on production R2 has not been processed.

## What this repository already did

008.5 verified the image and the idle service. 008.6 adds the staging guards, the empty allowlist, the runtime scripts and this runbook. 008.7 prepares the production canary and the read-only preflight. No new Railway deploy was made, no production database was contacted, and no production bucket was used. The running container does not contain the 008.6 or 008.7 code until the owner deploys it.
