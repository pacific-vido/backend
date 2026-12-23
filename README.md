# Pacificvido backend

NestJS 12 API for the Pacificvido private video host. This repository is the production foundation: configuration, Prisma ORM 7, PostgreSQL through the driver adapter, health checks, email/password registration, sessions, profile updates, global roles, private rooms, room members, and email invitations.

The backend implements direct browser-to-R2 multipart uploads and the upload session API. A separate worker pipeline uses FFmpeg to process videos and has been tested locally. Production uploads and processing are disabled by default; controlled canary and explicitly confirmed general queue scopes are prepared, but general production activation and end-to-end verification are separate owner-approved release gates. Direct playback is `POST /api/videos/:videoId/playback` and issues five-minute signed URLs only for processed rendition, thumbnail, and poster files after `canView`. Room playback is not implemented.

See [Videos API](docs/videos-api.md), [Video Worker](docs/video-worker.md), and [Production video rollout](docs/production-video-rollout.md) for the current implementation, verification status, and rollout constraints.

PostgreSQL is not connected in this workspace unless you set `DATABASE_URL` and run the app against a database you control. Railway deploy is not done from here.

## Stack

- Node.js 24 LTS (`.node-version`, `engines`)
- NestJS 12, TypeScript, ESM
- npm
- PostgreSQL
- Prisma ORM 7.10 (`prisma-client` generator, `prisma7.config.ts`, `@prisma/adapter-pg`)
- `@nestjs/config`
- Vitest (the test runner shipped with the NestJS 12 ESM CLI)
- Railway Railpack

NestJS 12 publishes ESM-only packages. The official CLI pairs that module system with Vitest. Jest is not used.

## Prerequisites

- Node.js 24.19 or another 24.x release
- npm 11
- A PostgreSQL database when you want to apply migrations or call `GET /api/health/db` successfully

Check the local toolchain in PowerShell:

```powershell
node -v
npm -v
```

## Setup

From this directory:

```powershell
Copy-Item .env.example .env
```

Edit `.env` and replace `USER`, `PASSWORD`, `HOST`, and `DATABASE` with the real PostgreSQL values. Do not commit `.env`.

```powershell
npm ci
npm run prisma:generate
npm run start:dev
```

`npm ci` needs the committed `package.json` allowlist for Prisma install scripts (`allowScripts`). After a Prisma upgrade, approve the new engine scripts:

```powershell
npm approve-scripts prisma @prisma/engines
```

The API listens on `0.0.0.0` and `PORT` (default in the example is 3000).

- `GET http://localhost:3000/api/health` checks the process only.
- `GET http://localhost:3000/api/health/db` runs `SELECT 1`. A database failure returns HTTP 503 and a fixed JSON body. The response does not include the driver error or the connection string.
- `POST http://localhost:3000/api/auth/register` creates an unverified user and an email-verification token. `EMAIL_PROVIDER=log` accepts the message without sending it. `EMAIL_PROVIDER=gmail` sends it through Gmail SMTP. The response does not include the password, the password hash, or the verification token.

If PostgreSQL is down, the process still starts. `/api/health` stays available. Startup logs the error name only.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run build` | `prisma generate`, then `nest build` |
| `npm run start:prod` | `node dist/main.js` |
| `npm run prisma:generate` | Generate Prisma Client into `src/generated/prisma` |
| `npm run prisma:migrate:dev` | Create a migration from the schema against a development database |
| `npm run prisma:migrate:deploy` | Apply committed migrations. Use this only when you intend to change that database |
| `npm test` | Unit tests, one run |
| `npm run test:e2e` | HTTP tests with Prisma and email delivery mocked, including admin routes and private rooms |
| `npm run lint` | Oxlint |
| `npm run email:verify` | Build, then check Gmail SMTP authentication. No database writes and no test message |
| `npm run admin:bootstrap -- --user-id=<uuid>` | Assign the first super administrator. See [docs/admin-api.md](docs/admin-api.md). Not run on startup or deploy |
| `npm run test:integration:db` | PostgreSQL tests for admin concurrency and room cascades. Skips unless a separate local test database is confirmed. Does not use `DATABASE_URL` as a fallback |

`prisma db push` is not part of the workflow. Production schema changes go through committed migrations and `prisma migrate deploy`.

Registration uses the existing `users` and `auth_tokens` tables. It does not add a migration. `prisma/migrations/20261113170000_baseline` is the empty baseline; the MVP tables are in the later migration.

## Environment

Required:

| Variable | Role |
| --- | --- |
| `NODE_ENV` | `development`, `test`, or `production` |
| `PORT` | HTTP port. Railway injects this at runtime |
| `DATABASE_URL` | PostgreSQL URL, for example `postgresql://USER:PASSWORD@HOST:5432/DATABASE` |
| `FRONTEND_URL` | Absolute public site origin used in the verification link. Production requires `https` |
| `EMAIL_FROM` | Sender for verification mail. A bare address or `Name <address>` |
| `EMAIL_PROVIDER` | `log` in development and test, or `gmail` for SMTP. Production rejects `log` |
| `JWT_SECRET` | HS256 key for access tokens. 32–256 characters. Required in every environment, including development. There is no default, and the `.env.example` placeholder is rejected |
| `SMTP_HOST` | Required for `gmail`. `smtp.gmail.com` or `smtp.googlemail.com` |
| `SMTP_PORT` | Required for `gmail`. `465` (implicit TLS) or `587` (STARTTLS) |
| `SMTP_USER` | Required for `gmail`. The Gmail account used to authenticate |
| `SMTP_PASSWORD` | Required for `gmail`. A Google app password, not the account password |

`prisma generate` loads `prisma7.config.ts`, which reads `DATABASE_URL`. Generation does not open a connection and does not migrate. `npm run build` therefore needs the variable to be present, including on Railway.

Copy placeholders from `.env.example`. Real values stay in `.env` locally and in the Railway service variables.

## GitHub

The Nest CLI created a Git repository with no commits. From PowerShell, after reviewing `git status`:

```powershell
git add .
git status
git commit -m "Add the NestJS and Prisma foundation for Pacificvido."
git branch -M main
git remote add origin https://github.com/<USER>/<REPO>.git
git push -u origin main
```

Replace `<USER>` and `<REPO>`. Create the empty GitHub repository first. Do not force-push.

## Railway

These steps are for you to run in the Railway dashboard. Nothing here has been deployed.

1. Push the repository to GitHub.
2. In [Railway](https://railway.com/new), create a project and choose **Deploy from GitHub repo**. Select this repository. Railway uses Railpack because `railway.json` sets `"builder": "RAILPACK"`.
3. In the project canvas, choose **Create** → **Database** → **PostgreSQL**. Wait until the database is available.
4. Open the API service → **Variables**. Add a variable reference to the private database URL:
   - Name: `DATABASE_URL`
   - Value: `${{Postgres.DATABASE_URL}}`
   Use the variable reference Railway shows for your Postgres service (the service name may differ). Prefer this private URL. Do not paste the public URL into Git.
5. Add `NODE_ENV=production`. Railway also sets `NODE_ENV` at runtime; set it explicitly so validation is obvious. Railway sets `PORT` itself. Do not hardcode the port. Also set `FRONTEND_URL` to the public `https` origin, `EMAIL_FROM`, `EMAIL_PROVIDER`, and `JWT_SECRET`. `EMAIL_PROVIDER=log` is rejected in production. `EMAIL_PROVIDER=gmail` is allowed when `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, and `SMTP_PASSWORD` are set. `SMTP_PASSWORD` must be a Google app password. `JWT_SECRET` is the access-token signing key. Generate a new random value of at least 32 characters. Do not reuse the placeholder from `.env.example`. The process refuses to start when it is missing or weak.
6. Confirm the service settings match `railway.json`:
   - Build command: `npm run build` (`prisma generate && nest build`)
   - Start command: `npm run start:prod`
   - Healthcheck path: `/api/health`
7. Deploy the API once the variables exist. The first boot can serve `/api/health` before the baseline migration is applied. `/api/health/db` returns 503 until the database accepts connections.
8. Apply migrations only when you decide to change that database. In the API service, set the **pre-deploy command** to:

```text
npm run prisma:migrate:deploy
```

`railway.json` deliberately omits `preDeployCommand`, so a deploy does not migrate production until you add that command. Pre-deploy runs inside the private network and can reach `postgres.railway.internal`. Keep Prisma in production `dependencies` so the CLI is still in the image after Railpack prunes devDependencies.

Do not put `prisma migrate deploy` in the build command. The private database host is not available while the image is building. Do not use `prisma db push`.

After you add the pre-deploy command, redeploy and check the pre-deploy logs. Then open `/api/health/db`. A successful check looks like `{"status":"ok","database":"up"}`.

## Project layout

```text
prisma/schema.prisma
prisma/migrations/
prisma7.config.ts
src/main.ts
src/app.module.ts
src/common/
src/config/
src/database/
src/modules/auth/
src/modules/admin/
src/modules/rooms/
src/modules/email/
src/modules/health/
src/modules/users/
src/cli/
test/
railway.json
```

`src/generated/prisma` appears only after `prisma generate`.

## Global roles

`USER`, `MODERATOR`, and `SUPER_ADMIN` live on `users.global_role`. Registration always creates `USER`. The access token does not carry the role. `JwtAuthGuard` loads it from PostgreSQL, and `RolesGuard` checks that value. A global role does not open a private room or a private video.

Only an active `SUPER_ADMIN` can list users, read one user, change `globalRole`, or set `disabledAt`. Blocking revokes that user's refresh sessions inside the same transaction. The last active super administrator cannot be demoted or blocked. The first one is assigned with the bootstrap command above, from a trusted shell, and only for a user who already exists, has a verified email, and is not disabled. Do not add the command to the Railway start or pre-deploy command.

The HTTP contract, error codes, lock order, and test command are in [docs/admin-api.md](docs/admin-api.md).

## Private rooms

Every room is private. `USER`, `MODERATOR`, and `SUPER_ADMIN` may each create rooms. A global role does not open someone else's room. The owner is `rooms.owner_id`. `EDITOR` and `VIEWER` come from `room_members`. The owner is not a member row.

`POST /api/rooms`, `GET /api/rooms`, `GET /api/rooms/:id`, `PATCH /api/rooms/:id`, and `DELETE /api/rooms/:id` require a live access token. Responses that contain a room send `Cache-Control: no-store`. A caller who cannot see a room gets the same 404 as a missing room. A member who is not the owner gets 403 when changing or deleting it. Deleting a room uses the existing foreign-key cascades and does not delete the source video.

The room contract is in [docs/rooms-api.md](docs/rooms-api.md). Members and invitations are in [docs/room-members-api.md](docs/room-members-api.md).
