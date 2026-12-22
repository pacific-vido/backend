# Decisions

## NestJS 12 stays ESM, tests run on Vitest

NestJS 12 packages are ESM-only. The current Nest CLI scaffolds Vitest, and relative imports use `.js`. Jest is not the runner for this foundation: its ESM loader does not match the official Nest 12 setup. Unit tests live next to the code and run with `npm test` (`vitest run`, one shot).

## Prisma 7.10

- Config file is `prisma7.config.ts`. The CLI reads this name for Prisma ORM 7.10 and later.
- The generator is `prisma-client` (not `prisma-client-js`), with `moduleFormat = "esm"` and output in `src/generated/prisma`.
- That output is gitignored. `npm run build` runs `prisma generate` before `nest build`, including on Railway.
- Runtime uses `@prisma/adapter-pg`. `PrismaPg` receives a `pg.PoolConfig` (`connectionString`, `connectionTimeoutMillis`, and the UTC session option). Application code does not create a `pg.Pool`.
- `prisma` and `dotenv` are production dependencies so `prisma migrate deploy` still exists after Railpack prunes devDependencies.
- npm 11 blocks dependency install scripts until they are approved. `package.json` `allowScripts` allows the pinned Prisma engine scripts.

## Migrations are explicit

`start:prod` and `railway.json` do not run migrations. `prisma db push` is not used. Production applies committed SQL only when a pre-deploy command is set to `npm run prisma:migrate:deploy` after an explicit decision. A baseline migration contains no application tables.

## Liveness does not require PostgreSQL

If the database is unreachable at startup, the process still listens. `GET /api/health` stays available. `GET /api/health/db` runs `SELECT 1` and returns HTTP 503 with a fixed body. Error logs keep the error name only, not the driver message or connection string.

## Registration does not reveal whether an email is already in use

`POST /api/auth/register` returns HTTP 201 and `{ "message": "Registration successful. Please verify your email." }` when a new account is created and the verification message was accepted by the email adapter. The same status and body are returned when the email is already registered. The duplicate path does not create another user, another token, or another message, and the body does not include the account. A concurrent insert that loses `users_email_key` uses that same response. The acknowledgement is not proof that a new account was created.

If the account was created but the provider rejects the message, the API still returns HTTP 201 and the same acknowledgement as a successful registration or an email that is already registered. A distinct failure sentence would tell the caller that the address was not already in use. The user and the unused `EMAIL_VERIFICATION` token stay in place. The response and the error log keep the error name only: no provider details, recipient, raw token, message body, or password. The database transaction is closed before the network send. A later resend can issue a replacement token after the resend cooldown, including when this first delivery failed.

## Email verification is one-time and does not sign the user in

`POST /api/auth/verify-email` accepts `{ "token" }` and returns HTTP 200 `{ "message": "Email verified successfully." }` only when the SHA-256 of that secret matches an `EMAIL_VERIFICATION` row that is unused, unrevoked, and unexpired, and the user exists and is not disabled. The comparison is the unique `token_hash` lookup. A missing, malformed, used, revoked, expired, or blocked case returns the same HTTP 400 body: `Verification link is invalid or has expired.` The response does not contain a JWT, a refresh cookie, or the token.

Consumption runs in one transaction. The handler locks the user row, then the token row, with `SELECT … FOR UPDATE`, and reads the token again after those locks. It then sets `users.email_verified_at` and that row's `used_at` to the same timestamp, and sets `used_at` on the user's other unused `EMAIL_VERIFICATION` rows. `revoked_at` stays empty: `auth_tokens_type_shape_chk` requires that for this token type, and `used_at` is the shared consumption mark from the database design. A second presentation of the same secret sees `used_at` and is rejected. Two confirmations of one secret serialize on the row lock; the waiter observes `used_at`. Lock order is user, then token, so a resend (which locks the user and then updates tokens) cannot deadlock with verification.

The in-memory test double queues those lock keys inside one process. A passing test shows the handler's re-check logic. It does not execute PostgreSQL row locks or `CHECK` constraints. A future integration test against PostgreSQL still has to show that two concurrent confirmations consume the row once.

## Resend does not reveal whether an account needs verification

`POST /api/auth/resend-verification` accepts `{ "email" }`, normalizes it with trim and lowercase, and always returns HTTP 200 `{ "message": "If the account requires verification, an email will be sent." }` for an unknown address, a verified user, a disabled user, a cooldown, and a user who was sent a message. Invalid email syntax is HTTP 400. No token or account status is returned.

For an existing unverified, enabled user the handler locks that user row, counts `EMAIL_VERIFICATION` rows created in the last hour, and only then invalidates unused verification rows (`used_at`) and inserts a new 24-hour token. The raw secret is emailed only after commit, through the existing `EmailService`, as `FRONTEND_URL/verify-email?token=…`. A transaction failure does not send mail. The client still receives the neutral acknowledgement, because a 500 only for an existing user would confirm the address. The log records the error name only.

A second resend that arrives while the first transaction holds the user lock waits, then sees the new row inside the 60-second window and does not insert or send another link. That serialization is the PostgreSQL row lock. There is no outbox table. If the process stops after commit and before the provider accepts the message, the new token stays valid and no mail has been sent; the next resend is allowed once the cooldown has passed. A provider error is handled the same way: the token remains usable, the response matches the neutral acknowledgement, and another message can be requested after the cooldown. The cooldown is based on `created_at`, so a failed delivery still occupies the 60-second window.

Per-address limits use those existing rows, so they are shared by every application instance: at most one verification message per 60 seconds, and at most five `EMAIL_VERIFICATION` rows created in the trailing hour, including the row from registration. They do not change the HTTP body. Disabled, verified, and unknown addresses create no row and are not covered by this cap.

The separate IP limit is 30 requests per hour in process memory (`ResendRateLimitService`). It is applied before the user lookup, ignores `X-Forwarded-For`, and returns the same HTTP 429 for every address. It is not shared across instances, it resets on restart, and it tracks at most 10,000 keys before dropping the oldest. `trust proxy` is not enabled, so `req.ip` is the immediate TCP peer. Behind Railway's proxy that is the proxy address, not the end user, until a deliberate trust-proxy decision is made. This limiter is a basic brake. It is not a multi-instance production control.

`EMAIL_PROVIDER=log` is a development and test adapter. It records that a message was accepted and does not log the token or the recipient. Production validation rejects that provider. `EMAIL_PROVIDER=gmail` is the SMTP adapter described below. An unknown provider name still prevents boot.

## Verification mail can be sent through Gmail SMTP

`EMAIL_PROVIDER=gmail` sends the same composed verification message through Nodemailer. `AuthService` still depends only on `EmailService`. The host must be `smtp.gmail.com` or `smtp.googlemail.com`, so the app password is not offered to another server. Port 465 uses implicit TLS. Port 587 starts the session and then requires STARTTLS. Certificate checks stay enabled. Connection, greeting, DNS, and socket timeouts are 10s, 10s, 10s, and 20s. A failed send is not retried.

`SMTP_PASSWORD` is a Google app password from the environment. It is not the Google account password, and it is not written into source, HTTP responses, or logs. Startup errors name the missing variable and do not repeat the password or a rejected host. Delivery errors keep a fixed message and a safe name (`SmtpAuthenticationError`, `SmtpConnectionError`, `SmtpTimeoutError`, `SmtpRejectedError`, `SmtpUnavailableError`). Logs do not include the SMTP URL, the message body, or the verification token.

`EMAIL_FROM` may be a bare address or `Name <address>`. Gmail accepts it when that address is `SMTP_USER` or a verified send-as alias. Startup does not ask Google for the alias list. A mismatch is warned once, without the addresses. `npm run email:verify` checks the SMTP connection and authentication, then closes it. It does not insert users or tokens, does not change PostgreSQL, and does not send a message. Tests do not run it. Production may use `gmail` when the SMTP settings and an `https` `FRONTEND_URL` are valid.

Passwords are hashed with Argon2id (`m=19456`, `t=2`, `p=1`) via `@node-rs/argon2`. The PHC string stored in `password_hash` carries those parameters. The raw password is not trimmed before hashing.

## Sessions use a 15-minute access JWT and a rotating refresh cookie

`POST /api/auth/login` checks the password with the existing Argon2id verifier, then returns an access JWT and sets a refresh cookie. Registration and email verification still do not sign the user in. A wrong password, an unknown email, and a disabled account all return HTTP 401 `{ "message": "Invalid email or password." }`. The unknown-email path verifies a fixed Argon2id dummy hash with the same cost parameters, so that response does not skip the password work. An enabled account whose email is not verified returns HTTP 403 `Email address is not verified.` only after the password matches. A disabled account is rejected with the neutral 401 even when the email is also unverified.

The access token is an HS256 JWT signed with `jose`. `jwtVerify` is called with `algorithms: ['HS256']`, so the token header cannot select `none` or another algorithm. The claims are `sub`, `fam`, `iat`, and `exp`. `exp` is 15 minutes after `iat`. The token does not carry the email, the password, or `globalRole`. `JWT_SECRET` comes only from the environment. It is required in development, test, and production. There is no default. A missing, short, or placeholder value stops startup, and the error does not repeat the value.

The refresh secret is 32 random bytes, base64url-encoded. Only its SHA-256 hex is stored, as an `auth_tokens` row with `token_type = REFRESH`, a new `family_id`, `expires_at` 30 days out, and empty `used_at` and `revoked_at`. Each login creates a new family, so one user can have one family per device. The raw secret is `Set-Cookie` as `refresh_token`: `HttpOnly`, `Path=/api/auth`, `Max-Age` 30 days. It is not in the JSON body, the URL, or logs. Development and test use `SameSite=Lax` without `Secure`. That is sent on credentialed fetch between `http://localhost` ports, which are the same site. Production uses `Secure`, `SameSite=None`, and `Partitioned`. Hosts under `*.up.railway.app` are different sites because `railway.app` is a public suffix, and a Lax cookie is not included on that cross-site fetch. The access JWT is only in tab memory, so a reload then has nothing to restore. `Partitioned` stores the cookie in the top-level storefront's partition, so a browser that blocks unpartitioned third-party cookies still sends it when that storefront reloads. Logout clears the cookie with the same attributes.

`POST /api/auth/refresh` and `POST /api/auth/logout` read that cookie. They require the `Origin` header to equal the origin of `FRONTEND_URL`. A missing or different origin is HTTP 403 and does not rotate or revoke. CORS allows credentials only for that same origin. The Origin check is the CSRF control for `SameSite=None`: another site cannot forge that header.

Refresh reads the presented token, locks that user's row, then locks the token row with `SELECT … FOR UPDATE`, and reads both again. A valid row is marked `used_at` and a new refresh row is inserted in the same `family_id` with a new 30-day expiry. The response replaces the cookie and returns a new access JWT. If `used_at` is already set, the transaction sets `revoked_at` on every still-open refresh row in that family and returns normally. HTTP 401 is raised only after that transaction commits, so the revocation is not rolled back. If the user has `disabled_at`, the same transaction revokes that user's open refresh rows and then the request is HTTP 401. An expired or already revoked refresh is HTTP 401 without issuing a new row. Two overlapping refreshes of one secret serialize on the user row and then the token row: one rotates, and the waiter sees `used_at` and revokes the family, including the row the winner just inserted. The user-row lock is taken before the token lock so an account block, which uses the same order, cannot commit a revocation and then miss a refresh row inserted afterwards.

Logout locks the user row, then the presented token row, and revokes only that family. It clears the cookie. An unknown, malformed, or missing cookie still returns `{ "message": "Logged out successfully." }` and clears the cookie. It does not create a session and does not revoke other families. Repeating logout is the same response.

`GET /api/auth/me` uses `JwtAuthGuard`. The guard checks the Bearer signature and `exp`, loads the user by `sub`, rejects `disabled_at`, and requires one `REFRESH` row in `fam` with empty `used_at` and `revoked_at` and `expires_at` in the future. `globalRole` is read from that user row. A blocked user or a revoked family loses access immediately. The profile returns `avatar: null` until avatar delivery exists. `passwordHash`, token rows, and `disabledAt` are not returned.

Login allows 10 requests per 15 minutes per immediate peer address. Refresh allows 60 in the same window. The buckets are separate and live in process memory (`AuthRateLimitService`), like the resend limiter: they reset on restart, they are not shared by Railway replicas, they keep at most 10,000 keys, and they do not read `X-Forwarded-For`. `trust proxy` stays off, so `req.ip` is the proxy address in front of the app, not the end user, until a deliberate trust-proxy decision. HTTP 429 uses one body for every caller. This is a basic brake, not a multi-instance control.

The in-memory test double queues the refresh row lock inside one process and applies the partial one-active-refresh predicate in that process. A passing test shows the handler's re-check and the commit-then-401 order. It does not execute PostgreSQL `FOR UPDATE` or the partial unique index. A future integration test against PostgreSQL still has to show that two concurrent refreshes of one secret leave the family revoked after the losing request returns 401.

## Password reset is one-time and does not sign the user in

`POST /api/auth/forgot-password` accepts `{ "email" }`, normalizes it with trim and lowercase, and always returns HTTP 200 `{ "message": "If an eligible account exists, password reset instructions will be sent." }` for an unknown address, an unverified user, a disabled user, a per-account cooldown, and a user who was sent a message. Invalid email syntax is HTTP 400. No token or account status is returned.

A message is sent only for an existing user with `email_verified_at` set and `disabled_at` empty. The handler locks that user row, counts `PASSWORD_RESET` rows created in the last hour, and only then marks unused `PASSWORD_RESET` rows with `used_at` and inserts a new 30-minute token. `family_id` and `revoked_at` stay empty: `auth_tokens_type_shape_chk` requires that. Only the SHA-256 hex is stored. The raw secret is emailed after commit, through `EmailService`, as `FRONTEND_URL/reset-password?token=…`. The transaction is closed before SMTP. A transaction failure does not send mail. The client still receives the neutral acknowledgement. The log records the error name only.

A second request that arrives while the first transaction holds the user lock waits, then sees the new row inside the 60-second window and does not insert or send another link. Per-account limits use `auth_tokens.created_at`, so they are shared by every application instance: at most one new reset message per 60 seconds, and at most five `PASSWORD_RESET` rows created in the trailing hour. A failed delivery still occupies that window. The token remains usable until it expires or a later request replaces it. Disabled, unverified, and unknown addresses create no row.

The separate IP limit is 30 requests per hour in process memory (`PasswordResetRateLimitService`). It is its own bucket, applied before the user lookup, ignores `X-Forwarded-For`, and returns the same HTTP 429 for every address. It is not shared across instances, it resets on restart, and it tracks at most 10,000 keys before dropping the oldest. `trust proxy` is not enabled, so `req.ip` is the immediate TCP peer. Behind Railway's proxy that is the proxy address, not the end user, until a deliberate trust-proxy decision is made. This limiter is a basic brake. It is not a multi-instance production control. The per-account limits above are the control that holds across replicas.

`POST /api/auth/reset-password` accepts `{ "token", "newPassword" }` and returns HTTP 200 `{ "message": "Password reset successfully. Please sign in again." }` only when the SHA-256 matches an unused, unexpired `PASSWORD_RESET` row and the user exists and is not disabled. The new password uses the AUTH-001 policy and the existing Argon2id hasher. The response has no access JWT and no refresh cookie. `email_verified_at` and `global_role` are left as they are.

A missing, malformed, used, expired, wrong-type, or blocked case returns the same HTTP 400 body: `Password reset link is invalid or has expired.` The comparison is the unique `token_hash` lookup. An `EMAIL_VERIFICATION` or `REFRESH` secret is rejected and is not consumed.

Consumption runs in one transaction. The handler locks the user row, then the token row, with `SELECT … FOR UPDATE`, and reads the token again after those locks. It then sets `users.password_hash`, that row's `used_at`, `used_at` on the user's other unused `PASSWORD_RESET` rows, and `revoked_at` on every `REFRESH` row for that user that does not already have it. `revoked_at` is not written on `PASSWORD_RESET` rows. HTTP 400 is raised only after the transaction returns, so a rejection does not roll back a password change. A throw from the database rolls the whole transaction back and becomes HTTP 500 with a fixed message; the link stays usable. Two presentations of one secret serialize on the row lock; the waiter observes `used_at`. Lock order is user, then token, the same order as verification and resend.

`JwtAuthGuard` already requires a live refresh row in the access token's `fam`. After every open refresh row is revoked, previously issued access JWTs fail, including ones that have not reached `exp`. The next login with the new password creates a new family. The previous password no longer matches.

The in-memory test double queues those lock keys inside one process. A passing test shows the handler's re-check. It does not execute PostgreSQL row locks or `auth_tokens_type_shape_chk`. A future integration test against PostgreSQL still has to show that two concurrent resets consume the row once and that two concurrent forgot-password requests insert one token.

## A signed-in user can rename their profile and replace their password

`PATCH /api/users/me` requires the existing `JwtAuthGuard`. The only accepted field is `displayName`, trimmed to 1–60 characters. The user id is the `sub` of the access token that the guard already checked against a live refresh row. The handler locks that user row, reads it again, and updates `display_name` only when the account is still enabled. Prisma `@updatedAt` sets `updated_at`. The response is the same public profile as `GET /api/auth/me`, including `avatar: null`. Avatar columns, `password_hash`, `global_role`, email, and `disabled_at` are not accepted and are not returned. There is no route that updates a user by an id taken from the client.

`POST /api/auth/change-password` uses the same guard. It checks the current password with `PasswordService`, then the AUTH-001 policy, and refuses a new password that matches the current one. The Argon2id hash is computed before a transaction. Inside the transaction the handler locks the user row and writes the new hash only when `password_hash` is still the value that was verified. A concurrent change is HTTP 409 and does not overwrite the newer hash. The same transaction sets `revoked_at` on every refresh row that does not already have it, and `used_at` on unused `PASSWORD_RESET` rows. `revoked_at` stays empty on password-reset rows because `auth_tokens_type_shape_chk` requires that. A database error rolls the transaction back and returns HTTP 500 with a fixed message. The response is `{ "message": "Password changed successfully. Please sign in again." }`. The refresh cookie is cleared with the same attributes as logout. No new access token or refresh cookie is issued.

Attempts are limited to 5 per 15 minutes per authenticated user id in `AuthRateLimitService`. The bucket is that user id. The handler does not read `X-Forwarded-For`. An IP bucket would be the Railway proxy for every caller, so one shared address would throttle unrelated accounts together. The limiter is process-local, resets on restart, and is not shared across replicas. A wrong current password is HTTP 400 `Current password is incorrect.`

The in-memory test double queues the user-row lock in one process and records `updatedAt` where Prisma `@updatedAt` would. A passing test shows the re-check and the rollback. It does not execute PostgreSQL `FOR UPDATE`. A future integration test against PostgreSQL still has to show that two concurrent password changes leave one hash and that `updated_at` moves.

CORS allows `PATCH` so a browser storefront can call the profile route. `trust proxy` stays off.

## NestJS Observe is not part of this foundation

The CLI prompt can add Observe. This repository does not: the link step was not completed, and the service is outside the requested stack.

## Global roles are checked from the database, not from the access token

This clarifies DB-003, DB-101, DB-110, DB-115, and DB-119 for the admin API. It does not add a role table, a permission table, or a role-history table.

`USER`, `MODERATOR`, and `SUPER_ADMIN` stay the Prisma `GlobalRole` enum. Registration still writes `USER` only. Public DTOs reject `globalRole`, `role`, `disabled`, `disabledAt`, `actorId`, and any other extra field. A global role does not grant access to a private room or a private video. `SUPER_ADMIN` does not skip a route that lists only `USER`. There is no implicit role hierarchy.

`JwtAuthGuard` still loads the current user and requires a live refresh row. `RolesGuard` reads that user. It does not decode the JWT again and it does not read a role from the body, query, or headers. Handler metadata replaces controller metadata. A route with no `@Roles()` metadata is not further restricted by the guard. The guard is not a global `APP_GUARD`.

An active super administrator is a user with `globalRole = SUPER_ADMIN`, `disabledAt = null`, and `emailVerifiedAt` set. That definition is the one used to keep at least one administrator available. A disabled or unverified `SUPER_ADMIN` does not count.

`GET /api/admin/users`, `GET /api/admin/users/:id`, `PATCH /api/admin/users/:id/role`, and `PATCH /api/admin/users/:id/status` require a live access token and that active role. Responses that contain user records send `Cache-Control: no-store`. The admin record is separate from `PublicUserProfile`. It includes `disabledAt`, `createdAt`, and `updatedAt`. It does not include `passwordHash`, token hashes, or storage keys.

Role changes and account blocking run in one interactive transaction. The transaction takes `pg_advisory_xact_lock(1346454358, 1)` first. `1346454358` is the signed int4 for ASCII `PACV`. The second key is `1`, reserved for global administrator mutations. The lock is transaction-scoped. Prisma cannot deserialize the void result of `pg_advisory_xact_lock`, so the call is wrapped in a subquery that returns an integer. After the advisory lock, the transaction locks the actor and target user rows in sorted id order, reads the actor again, and only then writes. A lost actor role is HTTP 403. A disabled actor is HTTP 401. Removing the last active super administrator is HTTP 409 `LAST_ACTIVE_SUPER_ADMIN`. Promoting a disabled or unverified user to `SUPER_ADMIN` is HTTP 409 `SUPER_ADMIN_TARGET_NOT_ELIGIBLE`. The same role, or a disable that is already in place, does not write `updatedAt` again and does not log a second success event. A repeated disable still revokes any refresh row that is still open.

Blocking sets `disabledAt` to the server clock and sets `revokedAt` on every `REFRESH` row for that user with `revokedAt` null, including used and expired rows. Other auth-token types are not changed. Enabling sets `disabledAt` back to null, keeps `globalRole`, and does not clear `revokedAt` or issue a session. The user signs in again. Because `JwtAuthGuard` reads `globalRole` and `disabledAt` from the database, a role change applies on the next request that uses the existing access token. A request that already passed the guard is not re-checked until it ends.

Lock order for these paths is: global admin advisory lock when the operation is administrative, then user-row locks in sorted id order, then auth-token row locks when a specific token must be locked. Refresh creation, rotation, logout, password change, password reset, email verification, profile rename, role change, and account blocking follow that order. They do not take a token lock and then a user lock.

The first super administrator is assigned only by `npm run admin:bootstrap -- --user-id=<uuid>`. The command uses the same advisory lock, refuses a disabled or unverified user, and refuses when any other `SUPER_ADMIN` already exists, including a disabled one. Repeating it for the same active super administrator changes nothing and writes no second event. It is not run at HTTP startup and it is not part of deploy. Later promotions use the admin API.

Successful changes are written to the Nest logger after the transaction commits: `admin.user.role_changed`, `admin.user.disabled`, `admin.user.enabled`, and `admin.bootstrap.completed`. A rejected last-admin or ineligible promotion is logged as `admin.user.change_rejected` with the error code. The log is not a source of authorization. It is not an immutable audit log. Passwords, hashes, tokens, cookies, and connection strings are not written there.

The in-memory test double queues these lock keys in one process. PostgreSQL advisory locks and row locks are covered by `npm run test:integration:db` against a separate local database named with `test`, confirmed by `INTEGRATION_DATABASE_CONFIRM=pacificvido-integration`. That command does not fall back to `DATABASE_URL`. A room role remains a separate authorization check and is not implemented here.

## Private rooms use ownerId and membership

This is the room API for DB-003, DB-007, DB-009, DB-018, DB-103, DB-104, and DB-110. It does not add a table, a column, a migration, or a room role on the access token.

`RoomRole` is an application value: `OWNER`, `EDITOR`, or `VIEWER`. `OWNER` is true only when `rooms.owner_id` is the signed-in user. `EDITOR` and `VIEWER` are the existing `room_members.role` values. The owner is not inserted into `room_members`. `globalRole` is not an input to that decision, so `MODERATOR` and `SUPER_ADMIN` do not see or change a room unless they own it or have a membership row.

All three global roles may create a room. The handler locks that user row, reads `disabled_at` again, and inserts one `rooms` row with `owner_id` taken from the access token. The client cannot send `ownerId`, `myRole`, `globalRole`, or `visibility`. There is still no `rooms.visibility` column. Title is 1–80 characters after trim. Description is optional, trimmed, at most 400 characters, and stored as an empty string when omitted.

`GET /api/rooms` returns only rooms the caller owns or belongs to. `scope` is `all` (the default), `owned`, or `shared`. Search is a case-insensitive literal substring of `title`. `%`, `_`, and `\` are escaped before Prisma `contains`, which PostgreSQL evaluates as `ILIKE` with the default backslash escape. Pagination defaults are page 1 and limit 20, with a maximum limit of 100. Sort is `updatedAt DESC`, `id DESC`. The list query selects only the caller's membership row so `myRole` does not load every member. The response has no video count: a later per-viewer restriction must not be inferable from a shared total.

`GET /api/rooms/:id` returns 200 for an owner, editor, or viewer. A missing room and a room the caller cannot see both return 404 `Room not found.` A malformed id is 400. `PATCH` and `DELETE` are owner-only. An editor or viewer receives 403. Anyone else receives the same 404. The update writes only when `title` or `description` actually changes, and the `UPDATE` is constrained to `id` and `owner_id` after the room row is locked. `DELETE` is a physical delete constrained the same way. PostgreSQL cascades memberships, invitations, placements, placement restrictions, and room playlists. It does not delete `videos`, `video_files`, personal playlists, or placements of the same video in another room. There is no `deleted_at` on `rooms`.

Lock order for these writes is the acting user row, then that room row. They do not take the global admin advisory lock and they do not lock every room. A later invitation or membership change must keep that order, and must lock any other user rows only after the actor and the room, in sorted id order. After the user lock, the handler checks that the account still exists and `disabled_at` is empty. A request that already passed `JwtAuthGuard` is not cancelled when its refresh row is revoked during the write. Blocking the account is visible to the next request and to a write that has not yet passed this re-check.

Successful room responses send `Cache-Control: no-store`. CORS allows `DELETE` for the existing storefront origin. Credentials stay enabled. The origin list is unchanged.

The in-memory double used by unit and HTTP tests records these lock keys and simulates the list filter, including LIKE escapes. It does not execute PostgreSQL row locks, triggers, or foreign keys. Those are covered by `npm run test:integration:db` when `INTEGRATION_DATABASE_URL` points at a separate local database whose name contains `test` and `INTEGRATION_DATABASE_CONFIRM=pacificvido-integration`. That command does not fall back to `DATABASE_URL` and refuses a non-local host. Video placement is not part of this API.

## Room membership and invitations

This adds the member and invitation routes on the existing `room_members` and `room_invitations` tables. It does not add a table, a column, or a migration. `OWNER` remains `rooms.owner_id` and is still not a `room_members` row. There is no ownership transfer.

The room id parameter stays `:id`, matching the existing room routes. Member and invitation routes are:

- `GET /api/rooms/:id/members`
- `PATCH /api/rooms/:id/members/:userId`
- `DELETE /api/rooms/:id/members/:userId`
- `POST /api/rooms/:id/leave`
- `GET /api/rooms/:id/invitations`
- `POST /api/rooms/:id/invitations`
- `DELETE /api/rooms/:id/invitations/:invitationId`
- `POST /api/rooms/invitations/accept`

`:userId` is the user id, not the membership row id. A caller who cannot see the room gets the same 404 as a missing room, including `SUPER_ADMIN` without a membership. An editor or viewer who calls an owner-only route gets 403. Successful responses send `Cache-Control: no-store`.

`GET /api/rooms/:id/members` is allowed for the owner, an editor, and a viewer. Each item is `userId`, `displayName`, `role`, and `joinedAt`. The owner is first, with `joinedAt` taken from the room. Other rows follow `room_members.created_at`. The list does not include email, `globalRole`, `disabledAt`, password hashes, or avatar storage keys.

Only the owner can change a member between `EDITOR` and `VIEWER`, or remove a member. The same role does not write again. `OWNER` cannot be assigned, removed, or changed on these routes. The owner cannot leave. An editor or viewer can leave. Removal and leaving delete that `room_members` row and set that email's `PENDING` and `ACCEPTED` invitations for the room to `REVOKED` with `revoked_at`. An already accepted invitation keeps `accepted_at` and `accepted_by_id`, which `room_invitations_status_chk` allows. The next read of the room, including `GET /api/rooms?scope=shared`, no longer includes that user. `scope=owned` and `scope=all` are unchanged.

Only the owner can create, list, or revoke invitations. The body role is `EDITOR` or `VIEWER`. Email is trimmed and lowercased with the same helper as registration. The owner cannot invite their own email or an email that already belongs to a member. A second active invitation for the same room and email is HTTP 409. Active means `PENDING` and `expires_at` in the future. A `PENDING` row that is already past `expires_at` is marked `EXPIRED` inside the same transaction, and then a new row is inserted. The list returns only active rows and does not include `tokenHash` or the raw token.

The secret is 32 random bytes, base64url-encoded. Only its SHA-256 hex is stored. `expires_at` is seven days after issuance. The message is sent after the transaction commits, through `EmailService`, as `FRONTEND_URL/invitations/accept?token=…`. Logs record a fixed acceptance line or the error name. They do not record the token, the recipient, or the message body. If the provider rejects the message, the API revokes that still-pending row and returns HTTP 503 `Invitation email could not be sent.` It does not return 201. If that follow-up revoke also fails, the response is still 503 and the pending row can remain; the token was not emailed, and the owner can revoke it from the list. A crash after commit and before the provider accepts the message leaves the same pending row and sends no mail.

Creation is limited to 20 requests per hour per authenticated user id in process memory (`InvitationRateLimitService`). The bucket resets on restart, is not shared across instances, keeps at most 10,000 keys, and does not read `X-Forwarded-For`. HTTP 429 uses one body. This is a basic brake, not a multi-instance control.

`POST /api/rooms/invitations/accept` takes `{ "token" }` from the signed-in user. The handler locks that user, checks `disabled_at`, locks the room, then locks the invitation row, and reads the invitation again. A missing, malformed, revoked, already accepted, or mismatched email returns HTTP 400 `Invitation is invalid or has expired.` An unverified matching email returns that same body and does not consume the row, so the person can accept after verification. A `PENDING` row past `expires_at` is marked `EXPIRED` and then rejected; that write commits before the 400, so it does not roll back. A disabled account is HTTP 401 and does not consume the row.

Acceptance inserts one `room_members` row with `granted_role` and sets the invitation to `ACCEPTED` with `accepted_at` and `accepted_by_id` in the same transaction. If a membership row already exists, the second insert is not kept and the existing role is not upgraded. A repeated token sees `ACCEPTED` and does not create another membership. Two accepts of one token serialize on the user row and then the invitation row. Accept and revoke serialize on the room row and then the invitation row: one of them commits, and the waiter observes the new status. The room then appears in `GET /api/rooms?scope=shared` with `myRole` taken from the membership.

Lock order for these writes is the acting user, then the room, then the invitation rows. They do not take the global admin advisory lock. Other user rows are not locked: membership changes are serialized by the room row. After the user lock, the handler checks that the account still exists and `disabled_at` is empty.

The in-memory double records these lock keys, the partial one-pending invitation rule, and the owner-only invitation check inside this process. It does not execute PostgreSQL `FOR UPDATE`, `room_members_not_owner_trg`, `room_invitations_owner_only_trg`, or `room_invitations_status_chk`. `npm run test:integration:db` includes those checks when the integration database variables above are set. Without them the command skips and is not a PostgreSQL run.

## Video upload and storage is approved and not implemented

PV-VIDEO-003 records the approved upload architecture in [video-upload-storage.md](video-upload-storage.md). It does not add a module, a Prisma model, a migration, a Railway service, or a Cloudflare R2 bucket. DB-019, DB-109, and DB-111 were amended in [database-decisions.md](database-decisions.md) on 2026-12-07. DB-009 still forbids a direct playback route from accepting a client `roomId`.

The only MVP upload path is browser-to-R2 multipart. The API issues limited presigned part URLs and does not accept the file body. Single PUT is not part of the MVP. A video stays `UPLOADING`, `PROCESSING`, `READY`, or `FAILED`. Cancelling an upload session fails the video; it does not add `CANCELLED`. Soft delete stays `deleted_at`.

Each environment has one private bucket. Development is `pacificvido-dev-videos`. Production is `pacificvido-prod-videos`. They use different credentials and different environment variables. Development never targets the production bucket. The frontend does not choose a bucket. `PUBLIC` objects stay in the private bucket. The architecture task did not create either bucket. A later development-only preflight confirmed `pacificvido-dev-videos` and is recorded in [pv-video-004-preflight.md](pv-video-004-preflight.md). That preflight did not call the production bucket.

Processing runs in a second entrypoint of this repository, deployed later as its own Railway service. The existing API deployment is not rewritten. The queue is PostgreSQL. Redis is not added for rate limiting. One API instance is acceptable for the MVP, and the existing process-local limiters remain a temporary brake. A shared limiter is required before the API runs as more than one instance.

Numeric upload limits in the video document are configurable initial defaults pending validation on Railway. They are not measurements. The 16 MiB part size was checked against development R2 only. At this point the upload tables still needed an explicit task, and both production PostgreSQL and the production bucket were untouched. PV-VIDEO-005 prepared the schema. PV-VIDEO-005.2 later applied only that database migration. The production bucket stays untouched.

PV-VIDEO-005, 2026-12-10, is that schema task. It adds `VideoUploadSession` and `VideoProcessingJob` in `prisma/schema.prisma` and the migration `20261210191000_video_upload_and_processing_foundation`. It does not add `CANCELLED` to `VideoProcessingStatus`, does not change `videos` or `video_files` columns, and does not deploy the API.

PV-VIDEO-005.1, 2026-12-11, rechecked that migration on a separate local PostgreSQL 18.7 cluster with `server_encoding = UTF8` and did not apply it to production. Railway backup access was not available: no Railway CLI, no API token, and no local Railway session. A snapshot was not restored, and `prisma migrate deploy` was not run during that check. `prisma migrate status` at that time reported only `20261210191000_video_upload_and_processing_foundation` as pending. The two applied checksums matched the repository. The later application is PV-VIDEO-005.2.

`file_fingerprint` is required. The column stays `NOT NULL` with the 64-lowercase-hex check. The API text that called `fileFingerprint` optional is withdrawn in [video-upload-storage.md](video-upload-storage.md). The server does not invent the label.

Session MIME stays the lowercase `video/<token>` check already in the migration. That matches the approved PV-VIDEO-003 wording and the existing `video/%` check on original and rendition files. The future API accepts only `video/mp4`, `video/quicktime`, and `video/webm`. Those three values already pass the database check. The migration was not edited to narrow it.

`prisma migrate diff` from the migrated PostgreSQL 18.7 database to `schema.prisma` emits `DROP CONSTRAINT` for `room_video_restrictions_member_fk`, `room_video_restrictions_placement_fk`, and `video_comments_parent_video_fk`, together with the not-yet-applied upload objects while that migration was pending. Those three constraints stay. The diff is not applied. A migration that drops one of those names is rejected by `src/modules/videos/domain/migration-safety.spec.ts`. Partial-index predicates are stored by PostgreSQL 18 with enum casts and were not part of that diff. They are not rewritten to silence Prisma.

PV-VIDEO-005.2, 2026-12-11, applied `20261210191000_video_upload_and_processing_foundation` with one `npx prisma migrate deploy`. The user explicitly accepted doing this without a `pg_dump`, without a Railway snapshot, and without a restore test. That absence was not a blocker. The target was the existing Railway database `railway` at `shinkansen.proxy.rlwy.net:38314`, PostgreSQL 18.7, `server_encoding = UTF8`. The migration row finished at `2026-12-11T04:26:41.594Z`. Its checksum is `8d8923ea2ea81b36c078f35a52ebc3cc5499be417c97eb1d18a30f313de06042`, the same as the file. The two earlier checksums and their timestamps were unchanged. `prisma db push`, `migrate reset`, `migrate dev`, and `migrate resolve` were not used.

`prisma migrate status` then reported the schema up to date. Read-only catalog checks found 18 application tables, 12 enums, 57 checks, 37 foreign keys, 21 triggers, 20 functions, and 77 indexes on application tables. `video_upload_sessions` and `video_processing_jobs` are empty. The 18 triggers from the MVP migration are still present, and their definitions match the pre-migration baseline. The three composite foreign keys remain. Counts of the tables that already existed were unchanged: 2 users, 2 rooms, 1 room member, 1 room invitation, 29 `auth_tokens`, and zero rows in the other previous application tables. Those counts are not a logical backup. The migration SQL does not update or delete existing rows, and Prisma will not undo the DDL.

Before deploy, the local PostgreSQL 18.7 UTF-8 suite passed: `npm run test:integration:db` 27 tests, `npm test` 302 tests, `npm run lint`, `npm run build`, and `npx prisma validate`. The rooms integration test now records the surviving view as the room viewer and expects the owner insert to fail with `owner views are not counted`. View-count rules and triggers were not changed. The first `npm test` also failed one JWT unit test that flipped only unused bits of an HS256 signature; the test now changes the first signature character. Verification code was not changed. StorageModule, the Upload API, the worker, FFmpeg, playback, the frontend, the Railway application deploy, and Cloudflare R2 were not changed. No commit was created.

`file_fingerprint` remains required for the future Upload API. That API accepts only `video/mp4`, `video/quicktime`, and `video/webm`. The PostgreSQL MIME check was not narrowed. The remaining risk is that this schema change has no restorable backup from this stage. A later task is required before any upload code or another migration.

## R2 storage client is optional infrastructure

PV-VIDEO-006, 2026-12-11, adds `StorageModule` in `src/modules/storage`. It is the S3-compatible client for Cloudflare R2. It does not add an upload HTTP API, a controller, a Prisma model, a migration, a worker, or a Railway change. The current API still starts when all five `R2_*` variables are empty, because production Railway does not have those credentials yet. A partial set fails startup. A complete set builds one `S3Client` per process.

Development still uses only `pacificvido-dev-videos`. Production still uses only `pacificvido-prod-videos`. The endpoint must be `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. The client sets checksum calculation to `WHEN_REQUIRED` and `maxAttempts` to 1. SDK 3.729 and later would otherwise send CRC32 headers that R2 rejects, and the default retry would repeat `CreateMultipartUpload` and `CompleteMultipartUpload`. Reads may retry a temporary failure. A timeout of a write stays `STORAGE_OPERATION_UNCERTAIN` and is not retried.

The 900-second part URL and the 300-second playback URL are the caps in code. They are not new Accepted limits. 900 remains the VIDEO-022 initial default. 300 matches the five-minute window already accepted in DB-111. `If-None-Match: *` on `CompleteMultipartUpload` worked against the development bucket and is available only when the caller sets `ifNoneMatch`. The default complete does not send it, so the PV-VIDEO-004 recovery path stays an unconditional complete.

The development checks on 2026-12-11 used this module, not a separate script. A wrong part length returned HTTP 403. A 16 MiB part plus a 1 MiB tail became a 17 825 792 byte object. A streamed `PutObject` of a 2 MiB file worked. Create and list upload ids differed by bytes and were stored unchanged. Aborting the same id twice returned 204 both times; an unknown id returned `NoSuchUpload`. Neither abort result proves that a completed object is absent. A browser at `http://localhost:3001` put one 64 KiB part and read its ETag. The 16 MiB part in the same stage was sent by an HTTP client. The test prefix was empty afterwards. Production R2, production PostgreSQL, and Railway were not changed. No commit was created.

## Upload API registers the original and leaves the video processing

PV-VIDEO-007, 2026-12-14, adds `VideosModule` on the existing Prisma schema and `StorageService`. It does not add a migration, a worker, playback, renditions, thumbnails, posters, Redis, or a Railway change. A finished upload stays `PROCESSING` with one `PENDING` job. `READY` is not set.

Wire codes stay the accepted set in [video-upload-storage.md](video-upload-storage.md). Names from the task brief map onto them: `VIDEO_NOT_FOUND` is `NOT_FOUND`, a viewer upload is `FORBIDDEN`, a stranger or a `SUPER_ADMIN` without membership is `NOT_FOUND`, `VIDEO_QUOTA_EXCEEDED` is `QUOTA_EXCEEDED`, a file above 2 GiB is `VALIDATION`, `VIDEO_ACTIVE_SESSION_LIMIT` is `UPLOAD_LIMIT`, an expired session is `SESSION_CLOSED`, fingerprint and part mismatches are `CONFLICT`, `VIDEO_IDEMPOTENCY_CONFLICT` is `IDEMPOTENCY_CONFLICT`, and `VIDEO_RATE_LIMITED` is `RATE_LIMITED`. An unconfirmed R2 result is HTTP 503 with code `CONFLICT`. `STORAGE_NOT_CONFIGURED` stays 503. The library list uses `pageInfo` with the same page math as rooms.

`COMPLETING` may return to `OPEN` only when `ListParts` rejects the set before any `CompleteMultipartUpload`. That edge was not in the VIDEO-014 diagram. After a complete call, including a lost response, the session stays `COMPLETING` until head and fence agree. A stale fence cannot write the final row.

`INITIALIZING` without a stored upload id is no longer failed on the first sweep. One exact-key candidate from `ListMultipartUploads` is stored as the list-form id and is not compared byte for byte with a lost create id. Several candidates are left unresolved. A second empty observation after a 2 minute grace fails the session with `UPLOAD_CREATE_REJECTED`.

If abort finds an object of the declared size, the session becomes `FAILED` with `ABORT_OBJECT_REMAINS`, the `ORIGINAL` is registered, the video becomes `FAILED`, and no job is created. The object is not deleted. Soft delete or a disabled owner during an already confirmed complete still registers the `ORIGINAL` and completes the session, and does not queue processing. A deleted video then stays `UPLOADING`.

The first complete sends `ifNoneMatch`. `STORAGE_PRECONDITION_FAILED` does not delete the object and does not count as success. Quota numbers, the 16 MiB part size, the 24 hour session, the 3 minute operation lease, and the 30 part URLs per minute remain configurable initial defaults. The part-url limit is process-local and applies to one API instance. The sweeper does not start when `NODE_ENV` is `test`, when `UPLOAD_SWEEPER=off`, or when R2 is not configured. It does not scan the bucket or delete unknown objects.

CORS was not changed. `Idempotency-Key` is not in the allowed request headers, so a browser on another origin cannot send it until a later CORS task. The presigned part URL contains the storage key in its path and `uploadId` in its query. The API does not add those as JSON fields, does not store the URL, and does not log it.

The schema was not edited. Production PostgreSQL and production R2 were not changed. No commit was created. The HTTP contract and the local test commands are in [videos-api.md](videos-api.md).

## Upload recovery checks the session, not only the size

PV-VIDEO-007.1, 2026-12-14, hardens the Upload API before the processing worker. It does not add a migration, a worker, playback, or a Railway change, and it does not edit the Prisma schema.

Nest CORS allows `Authorization`, `Content-Type`, and `Idempotency-Key` for the single `FRONTEND_URL` origin. Credentials stay tied to that origin. The allowlist is not `*`. Cloudflare R2 bucket CORS was not changed.

`CreateMultipartUpload` stores metadata `pv-session` with the server session id. A client fingerprint is not written and is not proof of the bytes. A conditional complete that hits `STORAGE_PRECONDITION_FAILED` does not register `ORIGINAL`, delete the object, or release the quota reservation unless the object carries this session id. The ETag returned by the complete call that just succeeded is also proof for that call. Equal `Content-Length` alone is not. An uncertain object leaves the session in `COMPLETING` or `ABORTING`.

Abort of an object that does belong to the session is unchanged: `FAILED`, `ABORT_OBJECT_REMAINS`, one `ORIGINAL`, video `FAILED`, no job, object kept. That follows the PV-VIDEO-007 decision and VIDEO-018. A new upload of the same video is then `RETRY_NOT_ALLOWED` because an original exists, and nothing enqueues processing. Whether a later task should enqueue the normal job for that original, or expose the manual retry VIDEO-018 already allows, is an open product question. This task does not change that state machine.

Lock order for upload writes and for the future worker is the owner user, then the room when the transaction writes that room or `room_videos`, then the video, then the upload session, then the processing job. The global admin advisory lock is not taken. A `SKIP LOCKED` claim may lock only the job and must not then lock a user, room, or video. PostgreSQL locks are not held across R2 or FFmpeg. `failInitializing`, `expireOpen`, `markOpen`, and `releaseCompleteToOpen` now take the user lock before the video, matching claim and finalize.

The sweeper still does not start when `NODE_ENV` is `test`, when `UPLOAD_SWEEPER=off`, or when R2 is not configured. A cycle error does not stop the process. Expiry aborts the multipart and reads the key again before it releases the reservation. A late object or an uncertain head keeps the session open.

The schema was not edited. Production PostgreSQL, production R2, and Railway were not changed. No commit was created.

## Worker infrastructure does not claim jobs

PV-VIDEO-008.1, 2026-12-14, adds a second process at `src/worker.ts`. It does not import `AppModule`, does not open PostgreSQL, and does not read `backend/.env`. `GET /ready` stays HTTP 503 while `processingReady` is false, so a health check cannot treat the process as ready to take production jobs. The queue, `SKIP LOCKED`, heartbeat, and lease are not implemented. The lock order from PV-VIDEO-007.1 is unchanged and still not executed by this process.

`ABORT_OBJECT_REMAINS` is unchanged: the session is `FAILED`, the video is `FAILED`, the `ORIGINAL` is registered, no processing job exists, and the object counts against quota. A later user action Retry Processing is a proposal only. It is not Accepted and there is no Retry API.

The local encode profile (MP4, libx264, CRF 23, `veryfast`, 8 Mbps, AAC only when audio exists, no upscale, faststart, WebP stills) ran on synthetic files with FFmpeg 9.1. That run does not move the profile to Accepted and is not a Railway measurement. The previous 10 GiB temporary-disk figure is below the calculated peak for a 2 GiB, 60-minute input, because the output ceiling follows the bitrate cap and `+faststart` can keep a second copy. The working recommendation is 12 GiB for that worst case. Details, the binary source, and the benchmark are in [video-worker.md](video-worker.md).

`Dockerfile.worker` is prepared and was not built: Docker is not installed. `railway.json` and the API start command were not changed. Production PostgreSQL, production R2, and Railway were not changed. No commit was created. The schema and migrations were not edited.

## Processing queue claims jobs without publishing results

PV-VIDEO-008.2, 2026-12-14, adds the PostgreSQL processing queue inside `src/modules/video-processing/`. It does not add a migration, a processing pipeline, playback, a Retry API, or a Railway change, and it does not edit the Prisma schema. The sentence in the PV-VIDEO-008.1 record that the queue was not implemented describes that stage. This stage implements claim, lease, heartbeat, fencing, retry, recovery, cancellation, and the polling loop.

`WorkerModule` still does not import `AppModule`, `AuthModule`, `RoomsModule`, `VideosModule`, `DatabaseModule`, or `UploadSweeperService`, and it still does not read `backend/.env`. The ordinary `startWorker()` passes no processor, so it does not claim jobs. `PROCESSING_QUEUE_ENABLED` stays false, so `processingReady` stays false. Opening the queue requires `WORKER_PROCESSING_QUEUE=on`, `WORKER_QUEUE_CONFIRM=pacificvido-queue`, and `WORKER_DATABASE_URL`. That URL must pass the same local test-database guard as integration tests and must differ from `DATABASE_URL`. A production URL is refused. A processor with a real pipeline is refused. There is no method that sets `SUCCEEDED` or `READY`.

Claim is one parameterized statement: `FOR UPDATE SKIP LOCKED` on a due `PENDING` row, ordered by `run_after, id`, then the same statement sets `RUNNING`, `locked_by`, a PostgreSQL `lease_until`, and increments `attempts` and `fence`. That statement does not lock the user or the video. Later writes use a new transaction in the PV-VIDEO-007.1 order: owner, then video, then job, and they re-read the lease and fence. The queue does not write rooms. Locks are not held across FFmpeg, FFprobe, or R2.

A worker id is a fresh `w` plus UUID for the process and is not restored after restart. Ownership is `RUNNING`, matching `locked_by`, matching `fence`, and an unexpired lease. Heartbeat extends only that ownership, does not increment `attempts` or `fence`, and a zero-row update aborts the processor. PostgreSQL errors do not count as an extension. Stale fence updates change zero rows.

Retry reuses the same job row. Preliminary backoff, not Accepted, is 30 seconds after the first failed attempt and 120 after the second. Exhausted temporary attempts set the job `FAILED` with `permanent` false and the video `FAILED` when the domain transition allows it. Permanent media codes set `permanent` true. `ORIGINAL` stays, quota stays, and R2 objects are not deleted. Recovery returns an expired lease to `PENDING` with `WORKER_LOST` when attempts remain, and fails the job and video when they do not. It does not touch a lease a heartbeat has extended.

Cancellation applies when the video is soft-deleted, playback is blocked, or the owner is disabled. The job becomes `CANCELLED`, `permanent` stays false, and the original remains. Video `processing_status` is left unchanged because no Accepted rule defines that transition. That question stays open. The worker does not invent jobs for `ABORT_OBJECT_REMAINS`.

Shutdown stops new claims, aborts the processor, and keeps the heartbeat only until the shutdown timeout. An unconfirmed job stays `RUNNING` until the lease expires. `attempts` are not decreased. Windows verification is `app.close`. Linux `SIGTERM` delivery was not tested.

Lease seconds, heartbeat seconds, backoff, and the poll interval stay preliminary and are not Accepted. Railway infrastructure stays UNKNOWN. `Dockerfile.worker` was not built. Production PostgreSQL, production R2, and Railway were not changed. No commit was created. The schema and migrations were not edited. Details are in [video-worker.md](video-worker.md).

## Development processing pipeline publishes on an isolated queue

PV-VIDEO-008.3, 2026-12-14, connects `VideoProcessor` to the existing queue. The worker still does not import `AppModule` and still does not read `backend/.env`. The ordinary process does not claim jobs. A real pipeline starts only when the queue flags of PV-VIDEO-008.2 are set and, separately, `WORKER_PIPELINE=on`, `WORKER_PIPELINE_CONFIRM=pacificvido-pipeline`, the database guard still passes, and the bucket is exactly `pacificvido-dev-videos`. `NODE_ENV=production` is refused. `processingReady` stays false unless that mode is on and FFmpeg, the temp directory, PostgreSQL and the development bucket all answer.

The processor streams the original to `original.input`, probes it, encodes one MP4 rendition, writes a WebP thumbnail and poster from that rendition, checks the outputs, uploads them under attempt keys, and then commits three `VideoFile` rows, `SUCCEEDED` and `READY` in one short transaction. Lock order stays owner, video, job. R2 is not called inside the transaction. The SQL trigger is not bypassed. A stale fence, an expired lease, a soft-deleted video, `PLAYBACK_BLOCKED` and a disabled owner do not publish. Cancellation still does not change `processing_status`. That open question remains. `ABORT_OBJECT_REMAINS` is unchanged. There is no Retry Processing API.

Encode settings, thumbnail 320×180, poster 1280×720, lease, heartbeat, backoff and the poll interval stay preliminary and are not Accepted. A local one-second synthetic run is recorded in [video-worker.md](video-worker.md). It is not a Railway benchmark, and a smaller rendition is not a guarantee. Orphan cleanup of derivative objects that cannot be deleted safely is required before a production release and is not a sweeper yet. Linux `SIGTERM` was not verified. The schema, migrations, `railway.json`, the frontend and production were not changed. No commit was created.

## Deferred derivative cleanup does not run unless it is confirmed

PV-VIDEO-008.4, 2026-12-15, adds a deferred sweeper for derivative objects left after a lost lease, a crash, or an uncertain publication commit. It does not add a migration. The existing job row is enough: claim increments `attempts` and `fence` together, so attempt N is stored with fence N. A row where those two values differ is not touched. Keys come from the storage key factory for attempts `1..attempts`. The sweeper does not list the bucket.

An object is deleted only when it is one of those keys, `pv-job`, `pv-attempt` and `pv-fence` match that attempt, the key is not in `video_files`, the job is not `RUNNING`, the lease is not active, a terminal job has `finished_at`, and the grace period has elapsed. The default grace is 7200 seconds, longer than the one-hour object transfer timeout. An expired lease is not treated as proof that R2 has finished. A missing object is checked again on the next cycle and after a process restart. PostgreSQL is not locked across Head or Delete. Originals and original quota are not released. The destructive cycle is off unless `WORKER_ORPHAN_SWEEP=on` and `WORKER_ORPHAN_SWEEP_CONFIRM=pacificvido-orphan-sweep` on the development pipeline and `pacificvido-dev-videos`. Production bucket and `NODE_ENV=production` refuse that flag.

The disk peak now reserves the encode abort limit, 1.25 times the bitrate ceiling plus 1 MiB, and a second copy of that limit for Fast Start. For a 2 GiB, 60-minute input the preliminary recommendation is 14 GiB, not the earlier 12 GiB. It is not Accepted. `FFMPEG_THREADS` defaults to 2, range 1..8, and does not follow the host CPU count. That cap is not Accepted.

`PRODUCTION_PROCESSING_RELEASED` is false. A full set of production signals still refuses to start the pipeline. Deleting the development guards does not enable it. An infrastructure-only process may still listen with `NODE_ENV=production` while the pipeline flag is off. `GET /live` stays the liveness check. `GET /ready` stays HTTP 503 until processing is actually ready, so the first Railway healthcheck must use `/live`.

`railway.json` was not edited. `railway.worker.json` is a separate file and is not the API config. Railway's current docs say new services cannot opt into Config as Code, and applying a project-wide Infrastructure as Code file could change the API service, so that file was not created. The deployment steps are in [railway-video-worker-deployment.md](railway-video-worker-deployment.md). `Dockerfile.worker` was not built. Docker is not installed. Its status is NOT VERIFIED. Linux `SIGTERM` was not executed. Cancellation still does not change `processing_status`. A later policy is only proposed: soft delete keeps the status, a disabled owner or `PLAYBACK_BLOCKED` sets `FAILED`, and a lost lease with attempts left keeps `PROCESSING`. It was not implemented. There is no Retry Processing API.

The schema, migrations, frontend, production PostgreSQL, production R2 and Railway were not changed. No commit was created. Local Pipeline Hardening and Railway Infrastructure are separate statuses. Details and the benchmark are in [video-worker.md](video-worker.md).

## Railway infrastructure is up and staging processing is still closed

PV-VIDEO-008.5, recorded in PV-VIDEO-008.6 on 2026-12-15, built `Dockerfile.worker` and started Railway service `video-worker-dev` from `main`. Railway Pro, one replica, no public domain, healthcheck `/live`. The container is Debian with FFmpeg 5.1.9 and FFprobe 5.1.9, libx264, AAC and libwebp. Ephemeral disk was 25 GiB with about 24 GiB free. Idle RAM was about 90 MiB and idle CPU was about 0. A manual smoke test wrote a 5-second 1280×720 H.264/AAC MP4 and a WebP thumbnail. That was not the application pipeline. InfrastructureReady is true. ProcessingReady is false. The queue stayed off.

PV-VIDEO-008.6 does not deploy, does not migrate, and does not edit the Prisma schema. `src/database/local-database-guard.ts` is unchanged. Local queue mode still refuses every remote host. Remote staging is a separate mode: `WORKER_DATABASE_MODE=remote-staging`, `WORKER_STAGING_CONFIRM=pacificvido-remote-staging`, `WORKER_STAGING_ISOLATION_CONFIRM=pacificvido-staging-isolated`, the existing queue and pipeline confirms, bucket `pacificvido-dev-videos`, and a private `*.railway.internal` host on port 5432. The declared host, port and name must match `WORKER_DATABASE_URL`. The target must be listed in `AGREED_STAGING_DATABASE_TARGETS`. That list is empty. A database name containing `test` or `dev` is not an agreement. `WORKER_DATABASE_MODE=production`, a public proxy, a host or name containing `prod`, and the same identity as `DATABASE_URL` are refused. Queue off does not connect.

`NODE_ENV=production` on the image can start staging only when every staging confirmation is present and the bucket is `pacificvido-dev-videos`. `PRODUCTION_PROCESSING_RELEASED` stays false. `WORKER_PRODUCTION_PROCESSING=on` and `pacificvido-prod-videos` still refuse to start. The worker queue adapter passes `max: 4`, a 5-second connect timeout and a 10-second idle timeout to `PrismaPg`. The API client is unchanged and still passes only the connection string and connect timeout. Application code still does not construct its own `pg.Pool`.

The orphan sweeper walks pages of 20 after the last id, stops at 50 pages, and wraps so an earlier page is visited again. A page that does not advance stops the pass. Destructive deletion stays off. Readiness for a configured pipeline now includes `SELECT 1` and `HeadBucket`. The HTTP body is still the two flags. `/live` stays 200 and `/ready` stays 503 in infrastructure mode.

`node dist/ffmpeg-runtime-verify.js` and `node dist/worker-shutdown-check.js` are the Railway console checks. They are not in the running 008.5 image. The SIGTERM script refuses the main worker port and signals only a process it spawned. Neither script was executed on Railway in this task. FFmpeg was not upgraded.

The schema, migrations, frontend, production PostgreSQL, production R2 and the Railway service configuration were not changed. No commit was created. The first application video on Railway is not ready. Details are in [railway-video-worker-deployment.md](railway-video-worker-deployment.md) and [video-worker.md](video-worker.md).

## Production processing is prepared and stays off

PV-VIDEO-008.7, 2026-12-15. The owner decided not to keep a separate permanent staging platform. Local tests stay on local PostgreSQL and `pacificvido-dev-videos`. Remote-staging guards and the empty `AGREED_STAGING_DATABASE_TARGETS` list stay. A later production canary, if the owner runs it, uses the existing production API, production PostgreSQL, Railway service `video-worker-dev`, and private bucket `pacificvido-prod-videos`.

`PRODUCTION_PROCESSING_RELEASED` remains `false` in source. The runtime gate is `WORKER_PRODUCTION_RELEASE`, default unset. A deploy does not set it. Production mode also requires `WORKER_DATABASE_MODE=production`, an explicit `WORKER_DATABASE_URL` with no `DATABASE_URL` fallback, private Railway networking, a declared host, port and database name, Railway environment `production`, a matching project id and worker service name, the queue and pipeline confirms, `WORKER_PRODUCTION_CONFIRM=pacificvido-production-processing`, bucket `pacificvido-prod-videos`, and `WORKER_PROCESSING_SCOPE=canary`. `WORKER_PROCESSING_SCOPE=all` is refused. The canary filter is in the claim and recovery SQL before attempts or fence change. Orphan deletion stays off and is refused for the production bucket.

API uploads in production stay off when R2 is configured. `VIDEO_UPLOADS=canary` allows one server user UUID. Abort of the caller's own session remains. The production upload sweeper does not start unless `UPLOAD_SWEEPER` and its confirm are set, and then only for that user unless uploads are explicitly enabled for everyone.

`node dist/production-video-preflight.js` is read-only and was not run against production. The private hostname, port, and database name are still unconfirmed. No production connection, R2 call, migration, Railway edit, commit, or push was made. Production processing is NOT ACTIVATED. Production end-to-end verification is NOT VERIFIED. The runbook is [production-video-rollout.md](production-video-rollout.md).

## API and worker database sessions use UTC

PV-VIDEO-008.9, 2026-12-19. PostgreSQL `timestamptz` values are instants, but a non-UTC session can shift how the driver maps `Date` values and how `clock_timestamp()` comparisons are interpreted. The API `PrismaPg` pool and the worker queue pool both send the libpq startup option `-c timezone=UTC`. Because URL startup options can take precedence, the shared configuration also uses the pinned pg-pool's awaited onConnect hook to execute SET TIME ZONE 'UTC' before each new physical connection can be checked out. A failed initialization rejects that connection; subsequent connections run the same hook. Other URL parameters and startup options remain intact. This does not change the database server timezone, the schema, or Railway variables. After a connection succeeds, the process reads `current_setting('timezone')` and refuses a session that is not UTC, GMT, or Etc/UTC. A database that is unreachable at startup still leaves the API listening, as before. The worker readiness ping fails closed when that session check fails. Local integration clients use the same pool configuration, including when the isolated test database default timezone is not UTC.


## Explicit general queue scope (PV-VIDEO-008.10)

2026-12-22, owner-approved implementation scope: [Issue #6](https://github.com/pacific-vido/backend/issues/6). Extends the 008.7 runtime gate; the historical 008.7 decision remains recorded above. The code distinguishes isolated, canary and all scopes. Existing production authorization remains mandatory, plus the exact general confirmation `WORKER_GENERAL_PROCESSING_CONFIRM=pacificvido-general-processing` for `WORKER_PROCESSING_SCOPE=all`. Populated worker canary IDs are refused in all. Canary selection is unchanged; scope is also enforced by the direct lease/processor/publication entrypoints. No schema, access, storage or quota decisions are changed. All mode is not blanket API upload enablement. General production activation remains BLOCKED by independent QA, isolated R2 pipeline evidence, separately approved owner release gates and a fresh authorized read-only preflight. No production action is authorized by this entry. See [production-video-rollout.md](production-video-rollout.md).
