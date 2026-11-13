# Decisions

## NestJS 12 stays ESM, tests run on Vitest

NestJS 12 packages are ESM-only. The current Nest CLI scaffolds Vitest, and relative imports use `.js`. Jest is not the runner for this foundation: its ESM loader does not match the official Nest 12 setup. Unit tests live next to the code and run with `npm test` (`vitest run`, one shot).

## Prisma 7.10

- Config file is `prisma7.config.ts`. The CLI reads this name for Prisma ORM 7.10 and later.
- The generator is `prisma-client` (not `prisma-client-js`), with `moduleFormat = "esm"` and output in `src/generated/prisma`.
- That output is gitignored. `npm run build` runs `prisma generate` before `nest build`, including on Railway.
- Runtime uses `@prisma/adapter-pg`. `PrismaPg` receives a `pg.PoolConfig` (`connectionString` and `connectionTimeoutMillis`). Application code does not create a `pg.Pool`.
- `prisma` and `dotenv` are production dependencies so `prisma migrate deploy` still exists after Railpack prunes devDependencies.
- npm 11 blocks dependency install scripts until they are approved. `package.json` `allowScripts` allows the pinned Prisma engine scripts.

## Migrations are explicit

`start:prod` and `railway.json` do not run migrations. `prisma db push` is not used. Production applies committed SQL only when a pre-deploy command is set to `npm run prisma:migrate:deploy` after an explicit decision. A baseline migration contains no application tables.

## Liveness does not require PostgreSQL

If the database is unreachable at startup, the process still listens. `GET /api/health` stays available. `GET /api/health/db` runs `SELECT 1` and returns HTTP 503 with a fixed body. Error logs keep the error name only, not the driver message or connection string.

## NestJS Observe is not part of this foundation

The CLI prompt can add Observe. This repository does not: the link step was not completed, and the service is outside the requested stack.
