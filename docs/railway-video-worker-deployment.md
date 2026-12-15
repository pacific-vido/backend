# Railway video worker — deployment runbook

PV-VIDEO-008.4, 2026-12-15. This is the owner's checklist for a future development Worker. It does not deploy anything. Production processing is not activated. `railway.json` of the API service stays as it is.

Local Pipeline Hardening and Railway Infrastructure are different statuses. The second becomes VERIFIED only after this repository's Worker image is built and the process is started on Railway's Linux runtime. That has not happened: Docker is not installed on the development machine, and `Dockerfile.worker` is NOT VERIFIED.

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
9. Do not point this service at production PostgreSQL. If a database is required for a later development pipeline, create or select a development database whose name contains `test` and does not contain `prod`, and set `WORKER_DATABASE_URL` to it. That URL must differ from the API `DATABASE_URL`. The same local-test guard used in development still applies. A production URL is refused.
10. For a later development pipeline, set the five R2 variables to `pacificvido-dev-videos` only. Do not use the production bucket.
11. Deploy once with the queue off. The healthcheck is `/live`. Do not set the deployment healthcheck to `/ready`: in this mode it returns HTTP 503 on purpose. `/ready` may be opened by hand. `infrastructureReady` can be true while `processingReady` stays false. The body has no credentials, database URL, storage keys, temp paths or video ids. `/api/health` belongs to the API and was not changed.
12. In the deploy log, confirm `ffmpeg` and `ffprobe` ran during the image build (the Dockerfile fails the build if libx264, AAC, libwebp, the MP4 muxer, the mov and matroska demuxers, or the scale, fps and format filters are missing). Debian's FFmpeg is not FFmpeg 9.1. After the container is up, run `ffmpeg -version` and a short encode in a one-off shell if Railway gives one, and compare rotation, scale, fps, WebP and faststart with the local notes in [video-worker.md](video-worker.md). Record the result. Until that shell runs, the image stays NOT VERIFIED.
13. Redeploy or restart the service once and confirm the platform sends SIGTERM and the process exits before the 60-second drain. A Windows `app.close` result is not this test. On Linux the child FFmpeg process is in its own process group; that path has not been executed here.
14. Watch CPU, RAM and ephemeral disk during the idle boot. They will not represent an encode. Record them and do not treat 2 vCPU or 2 GiB as confirmed.
15. Only after the image, `/live`, and the development database are acceptable, set the development pipeline. Keep `NODE_ENV=development` for this step. `NODE_ENV=production` together with the pipeline flag is refused.

    ```text
    NODE_ENV=development
    WORKER_PROCESSING_QUEUE=on
    WORKER_QUEUE_CONFIRM=pacificvido-queue
    WORKER_DATABASE_URL=<development URL, not the API URL>
    WORKER_PIPELINE=on
    WORKER_PIPELINE_CONFIRM=pacificvido-pipeline
    R2_ACCOUNT_ID=<development account>
    R2_ACCESS_KEY_ID=<development key>
    R2_SECRET_ACCESS_KEY=<development secret>
    R2_BUCKET=pacificvido-dev-videos
    R2_ENDPOINT=https://<development account>.r2.cloudflarestorage.com
    WORKER_ORPHAN_SWEEP=off
    ```

    `/ready` may then return 200 when FFmpeg, the temp directory, PostgreSQL and the development bucket all answer. If any of those is down, it stays 503. That is the right time to consider `/ready` as a deployment healthcheck. Do not switch the healthcheck before this mode is the one you intend to run.

16. Upload one real development video through the existing API and confirm the job reaches `SUCCEEDED` and the video `READY`. Then stop the Worker (step 18) and confirm a second deploy does not publish a result after the lease is gone.
17. Leave orphan deletion off until a development run has shown the logs you expect. To enable it later, on this same development service only:

    ```text
    WORKER_ORPHAN_SWEEP=on
    WORKER_ORPHAN_SWEEP_CONFIRM=pacificvido-orphan-sweep
    WORKER_ORPHAN_GRACE_SECONDS=7200
    ```

    The sweeper deletes only derivative keys whose metadata matches a finished attempt, after the grace period. It does not delete originals and it does not free original quota.

18. To stop the Worker, set `WORKER_PIPELINE=off` and `WORKER_PROCESSING_QUEUE=off`, or pause the service in Railway. In-flight work is aborted. A job whose publication was not confirmed stays `RUNNING` until the lease expires, and recovery returns it to the queue if attempts remain. Do not delete R2 objects by hand from the Railway shell.

## Not yet allowed

Do not deploy this Worker against production PostgreSQL or `pacificvido-prod-videos`. `WORKER_PRODUCTION_PROCESSING=on` is refused in this release even if every other production variable is present. Removing the development checks from the source would not enable it: `PRODUCTION_PROCESSING_RELEASED` is false.

Production deployment needs all of the following, and still needs a separate decision after they exist:

- the image has been built and started on Railway, including a real Linux SIGTERM;
- a measured encode on that service, not the local laptop numbers;
- ephemeral disk or an explicitly resized volume that covers the measured peak;
- a Worker database URL that is the intended production database, not a copy of the API's development guard;
- the production bucket and its own credentials;
- orphan deletion reviewed against that bucket;
- a written decision that `PRODUCTION_PROCESSING_RELEASED` may change.

## What this repository already did

The checklist above is manual. The code, `Dockerfile.worker`, `railway.worker.json` and this document are in the repository. No Railway service was created, no production database was contacted, and no production bucket was used.
