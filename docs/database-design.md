# Архитектура базы данных MVP

Этот документ — источник требований к 16 таблицам MVP и к правилам, которые API обязан соблюдать. Продуктовые правила со статусами лежат в [database-decisions.md](database-decisions.md). Таблицы загрузки и их применение описаны в [video-upload-storage.md](video-upload-storage.md). Upload API ещё не реализован. Слово «должен» здесь означает требование к схеме и к API.

Итоговая применённая на production модель — **18 прикладных таблиц**: 16 таблиц MVP и таблицы `video_upload_sessions`, `video_processing_jobs`. Отдельной таблицы auth-сессий нет: refresh-токен живёт в `auth_tokens` (DB-113). Отдельной таблицы изображений нет: аватар лежит на `users`, превью и обложка — в `video_files` (DB-114). Журнала смены глобальных ролей нет (DB-115). Миграция `20261210191000_video_upload_and_processing_foundation` применена к Railway PostgreSQL 2026-12-11. Пользователь явно разрешил это без предварительной резервной копии. Колонки прежних таблиц этой миграцией не менялись.

`prisma/schema.prisma` содержит 18 прикладных моделей. Миграция `prisma/migrations/20261120180000_pacificvido_mvp_schema` применена 2026-11-21; запись — в [production-migration-report.md](production-migration-report.md). Baseline `prisma/migrations/20261113170000_baseline` не меняется. Этот документ не разрешает ещё одну миграцию, повторный `prisma migrate deploy` и `prisma db push`.

## Что уже есть и сохраняется

Решения из [decisions.md](decisions.md) остаются в силе:

- Prisma ORM 7.10, генератор `prisma-client`, ESM, клиент в `src/generated/prisma`. URL базы живёт в `prisma7.config.ts`, не в `schema.prisma`.
- Runtime использует `@prisma/adapter-pg`. Отдельный `pg.Pool` в коде приложения не создаётся.
- Прикладные таблицы MVP есть в `schema.prisma` и в миграции `20261120180000_pacificvido_mvp_schema`. Следующее изменение схемы — только отдельное явное задание. Таблицы загрузки в уже применённую миграцию MVP не дописывались: они пришли отдельной миграцией `20261210191000_video_upload_and_processing_foundation`, применённой 2026-12-11.
- `start:prod` миграции не запускает. Production применяет уже закоммиченный SQL лишь после отдельного решения о pre-deploy.
- Liveness (`GET /api/health`) не зависит от базы. Секреты и текст ошибок драйвера в ответы и логи не попадают.

Имена будущих Prisma-моделей — PascalCase, поля — camelCase. В PostgreSQL таблицы и колонки — snake_case через `@@map` и `@map`.

| Prisma-модель | Таблица |
| --- | --- |
| `User` | `users` |
| `AuthToken` | `auth_tokens` |
| `Video` | `videos` |
| `VideoFile` | `video_files` |
| `Room` | `rooms` |
| `RoomMember` | `room_members` |
| `RoomInvitation` | `room_invitations` |
| `RoomVideo` | `room_videos` |
| `RoomVideoRestriction` | `room_video_restrictions` |
| `Playlist` | `playlists` |
| `PlaylistVideo` | `playlist_videos` |
| `VideoComment` | `video_comments` |
| `VideoBookmark` | `video_bookmarks` |
| `VideoLike` | `video_likes` |
| `VideoView` | `video_views` |
| `VideoModerationAction` | `video_moderation_actions` |
| `VideoUploadSession` | `video_upload_sessions` |
| `VideoProcessingJob` | `video_processing_jobs` |

## Соглашения

- Первичные ключи: `UUID`, в SQL `DEFAULT gen_random_uuid()`. В Prisma: `@id @default(uuid()) @db.Uuid`. Нужен PostgreSQL 13 или новее. Версию сервера Railway нужно проверить до первой миграции.
- Время: `TIMESTAMPTZ` (`@db.Timestamptz(6)`). Момент создания по умолчанию: `now()` / `@default(now())`.
- `updated_at` ведёт Prisma `@updatedAt`. Это не триггер: прямой SQL колонку сам не сдвинет.
- Перечисления — типы PostgreSQL. Значения enum записаны в верхнем регистре.
- Внешний ключ всегда задаёт `ON DELETE` и `ON UPDATE`. `ON UPDATE` у всех связей этого документа — `RESTRICT`: UUID первичного ключа не меняется.
- Клиентские `userId`, `roomId` и роль внутри JWT не доказывают доступ. Субъект берётся из серверной сессии, затем строка пользователя читается из базы. Default deny.
- Бинарные объекты в PostgreSQL не хранятся. Колонок `BYTEA` и постоянных публичных URL нет.

### Перечисления

| Тип | Значения |
| --- | --- |
| `global_role` | `USER`, `MODERATOR`, `SUPER_ADMIN` |
| `video_visibility` | `PRIVATE`, `UNLISTED`, `PUBLIC` |
| `video_processing_status` | `UPLOADING`, `PROCESSING`, `READY`, `FAILED` |
| `video_moderation_status` | `CLEAR`, `HIDDEN_FROM_FEED`, `PLAYBACK_BLOCKED` |
| `video_file_kind` | `ORIGINAL`, `RENDITION`, `THUMBNAIL`, `POSTER` |
| `room_member_role` | `VIEWER`, `EDITOR` |
| `invitation_status` | `PENDING`, `ACCEPTED`, `REVOKED`, `EXPIRED` |
| `auth_token_type` | `EMAIL_VERIFICATION`, `PASSWORD_RESET`, `REFRESH` |
| `playlist_visibility` | `PRIVATE`, `UNLISTED`, `PUBLIC` |
| `moderation_action` | `HIDE_FROM_FEED`, `RESTORE_TO_FEED`, `BLOCK_PLAYBACK`, `UNBLOCK_PLAYBACK` |

`video_processing_status` сопоставляется с демо storefront так: `uploading` → `UPLOADING`, `processing` → `PROCESSING`, `ready` → `READY`, `error` → `FAILED`. Процент обработки в базу не пишется.

## ER-диаграмма

На диаграмме показаны внешние ключи, которые являются настоящими связями PostgreSQL. Совпадение комнаты плейлиста и ролика внешним ключом не является: его держит триггер `playlist_videos_same_room`. У `room_video_restrictions` две составные связи. Prisma их в `schema.prisma` не объявляет; их добавляет сырой SQL, описанный ниже.

`auth_tokens.family_id` — группировка refresh-токенов одной сессии, не внешний ключ.

```mermaid
erDiagram
  users ||--o{ auth_tokens : has
  users ||--o{ videos : owns
  users ||--o{ rooms : owns
  users ||--o{ room_members : joins
  users ||--o{ room_invitations : invites
  users |o--o{ room_invitations : accepts
  users ||--o{ room_videos : adds
  users ||--o{ room_video_restrictions : creates
  users ||--o{ playlists : owns
  users ||--o{ playlist_videos : adds
  users ||--o{ video_comments : writes
  users |o--o{ video_comments : hides
  users ||--o{ video_bookmarks : saves
  users ||--o{ video_likes : likes
  users |o--o{ video_views : watches
  users ||--o{ video_moderation_actions : performs

  videos ||--o{ video_files : stored_as
  videos ||--o{ room_videos : placed_in
  videos ||--o{ playlist_videos : listed_in
  videos ||--o{ video_comments : has
  videos ||--o{ video_bookmarks : marked_in
  videos ||--o{ video_likes : receives
  videos ||--o{ video_views : records
  videos ||--o{ video_moderation_actions : audited_by

  rooms ||--o{ room_members : has
  rooms ||--o{ room_invitations : has
  rooms ||--o{ room_videos : contains
  rooms |o--o{ playlists : scopes

  room_members ||--o{ room_video_restrictions : "FK room_id, user_id"
  room_videos ||--o{ room_video_restrictions : "FK room_id, video_id"

  playlists ||--o{ playlist_videos : orders
  video_comments |o--o{ video_comments : "FK parent_id, video_id"

  users {
    uuid id PK
    text email UK
    timestamptz email_verified_at
    text password_hash
    text display_name
    enum global_role
    timestamptz disabled_at
    text avatar_bucket
    text avatar_storage_key
    text avatar_mime_type
    bigint avatar_byte_size
    timestamptz created_at
    timestamptz updated_at
  }

  auth_tokens {
    uuid id PK
    uuid user_id FK
    text token_hash UK
    enum token_type
    uuid family_id
    timestamptz expires_at
    timestamptz used_at
    timestamptz revoked_at
    timestamptz created_at
  }

  videos {
    uuid id PK
    uuid owner_id FK
    text title
    text description
    enum visibility
    enum processing_status
    enum moderation_status
    boolean listed_in_feed
    boolean comments_enabled
    timestamptz published_at
    bigint view_count
    timestamptz deleted_at
    timestamptz created_at
    timestamptz updated_at
  }

  video_files {
    uuid id PK
    uuid video_id FK
    enum kind
    text bucket
    text storage_key
    bigint byte_size
    text mime_type
    int width_px
    int height_px
    text codec
    int duration_ms
    timestamptz created_at
  }

  rooms {
    uuid id PK
    uuid owner_id FK
    text title
    text description
    timestamptz created_at
    timestamptz updated_at
  }

  room_members {
    uuid id PK
    uuid room_id FK
    uuid user_id FK
    enum role
    timestamptz created_at
  }

  room_invitations {
    uuid id PK
    uuid room_id FK
    text email
    uuid invited_by_id FK
    enum granted_role
    enum status
    text token_hash UK
    timestamptz expires_at
    timestamptz accepted_at
    uuid accepted_by_id FK
    timestamptz revoked_at
    timestamptz created_at
  }

  room_videos {
    uuid id PK
    uuid room_id FK
    uuid video_id FK
    uuid added_by_id FK
    timestamptz created_at
  }

  room_video_restrictions {
    uuid id PK
    uuid room_id
    uuid video_id
    uuid user_id
    uuid created_by_id FK
    timestamptz created_at
  }

  playlists {
    uuid id PK
    uuid owner_id FK
    uuid room_id FK
    text title
    text description
    enum visibility
    timestamptz created_at
    timestamptz updated_at
  }

  playlist_videos {
    uuid id PK
    uuid playlist_id FK
    uuid video_id FK
    int position
    uuid added_by_id FK
    timestamptz created_at
  }

  video_comments {
    uuid id PK
    uuid video_id FK
    uuid author_id FK
    uuid parent_id FK
    text body
    int timecode_seconds
    timestamptz created_at
    timestamptz updated_at
    timestamptz deleted_at
    timestamptz hidden_at
    uuid hidden_by_id FK
  }

  video_bookmarks {
    uuid id PK
    uuid user_id FK
    uuid video_id FK
    int timecode_seconds
    text note
    timestamptz created_at
    timestamptz updated_at
  }

  video_likes {
    uuid user_id PK_FK
    uuid video_id PK_FK
    timestamptz created_at
  }

  video_views {
    uuid id PK
    uuid video_id FK
    uuid user_id FK
    timestamptz created_at
  }

  video_moderation_actions {
    uuid id PK
    uuid video_id FK
    uuid actor_id FK
    enum action
    enum from_status
    enum to_status
    text reason
    timestamptz created_at
  }
```

Необязательные поля: `users.email_verified_at`, `users.disabled_at`, четыре колонки аватара сразу, `auth_tokens.family_id`, `auth_tokens.used_at`, `auth_tokens.revoked_at`, `videos.published_at`, `videos.deleted_at`, размеры и кодек в `video_files`, `playlists.room_id`, поля принятия и `revoked_at` приглашения, `video_comments.parent_id`, `timecode_seconds`, `deleted_at`, `hidden_at`, `hidden_by_id`, `video_bookmarks.note`, `video_views.user_id`. Точная допустимость `NULL` — в карточках таблиц. `video_views.user_id` в MVP фактически заполнен: триггер отклоняет вставку без пользователя.

## Глобальные роли

Колонка `users.global_role` — единственное место глобальной роли. Отдельных таблиц ролей и разрешений нет.

| Роль | Полномочия |
| --- | --- |
| `USER` | Публикует собственные видео, владеет своими комнатами, смотрит то, что разрешает `canView`. |
| `MODERATOR` | Может переводить публичный ролик между `CLEAR` и `HIDDEN_FROM_FEED`. Не ставит `PLAYBACK_BLOCKED` и не меняет глобальные роли. |
| `SUPER_ADMIN` | Имеет полномочия модератора. Дополнительно ставит и снимает `PLAYBACK_BLOCKED`, меняет `global_role` и блокирует вход через `users.disabled_at`. |

Глобальная роль не выдаёт членство в комнате и не даёт читать чужое приватное видео. `canView` роль не получает. Смена роли не пишется в `video_moderation_actions`.

Смену `global_role` выполняет только `SUPER_ADMIN`, транзакцией с `pg_advisory_xact_lock` на постоянном ключе ролей. В этой транзакции приложение считает оставшихся `SUPER_ADMIN` и отклоняет разжалование последнего. Операционный журнал получает действие, id актёра, id цели, прежнюю и новую роль. Токены, хеши, cookie и строка подключения в журнал не пишутся.

### Первый SUPER_ADMIN

Первого `SUPER_ADMIN` назначает одноразовая административная команда или seed. Команда выполняется только там, где уже есть доступ к базе. Она не входит в `start:prod` и не вызывается из HTTP.

- На вход подаётся id уже существующего пользователя, не email из клиентского запроса.
- Если пользователь не найден, команда завершается ошибкой и никого не создаёт.
- Если у этого пользователя роль уже `SUPER_ADMIN`, команда завершается успехом и роль не переписывает.
- Иначе роль становится `SUPER_ADMIN`.
- Регистрация сама всегда создаёт `USER`.
- Журнал тот же, что у смены роли, без секретов.

## Модель доступа

Три субъекта не смешиваются:

- владелец видео — `videos.owner_id`;
- владелец комнаты — `rooms.owner_id`;
- кто разместил видео в комнате — `room_videos.added_by_id`.

В MVP `added_by_id` совпадает с `videos.owner_id`: разместить можно только свой ролик. Колонки всё равно разные, потому что владелец комнаты и владелец видео могут быть разными людьми. `owner_id` видео и комнаты после вставки не меняются.

### Полномочия в комнате

| Действие | Владелец комнаты | `EDITOR` | `VIEWER` |
| --- | --- | --- | --- |
| Смотреть видео комнаты, кроме персонального запрета | да | да | да |
| Добавить своё видео, в том числе только что загруженное в свою видеотеку | да | да | нет |
| Снять своё размещение | да, как владелец видео | да, как владелец видео | нет |
| Снять чужое размещение | да | нет | нет |
| Создать, переименовать, изменить, удалить комнатный плейлист | да | да | нет |
| Менять состав и порядок комнатного плейлиста | да | да | нет |
| Менять название и описание комнаты, удалить комнату | да | нет | нет |
| Приглашать, исключать, менять роль участника | да | нет | нет |
| Ставить и снимать `room_video_restrictions` | да | нет | нет |
| Редактировать или удалять чужое видео как объект | нет | нет | нет |

Редактор не получает `videos.owner_id` чужого ролика. Право менять исходное видео есть только у его владельца и не следует из роли в комнате.

Для комнатного плейлиста право изменения определяется ролью в комнате, а не `playlists.owner_id`. Колонка `owner_id` хранит создателя. Личный плейлист (`room_id IS NULL`) видит и меняет только его создатель.

Приглашение создаёт только владелец комнаты. `granted_role` — `VIEWER` или `EDITOR`. Редактор новый приглашения не отправляет.

### Видимость видео

Новая строка создаётся с `visibility = PRIVATE`.

| Видимость | Кто смотрит | Лента и поиск |
| --- | --- | --- |
| `PRIVATE` | Владелец видео и люди с явным правом. В MVP явное право — комната, где ролик размещён. | Нет |
| `UNLISTED` | Тот, кто знает UUID. Отдельного slug нет. | Нет |
| `PUBLIC` | Прямой доступ есть и без комнаты, в том числе у анонима, если ролик можно воспроизводить. | Только вместе с остальным предикатом ленты |

`listed_in_feed` — настройка владельца. Значение `true` само по себе ролик в ленту не кладёт. По умолчанию `false`.

Предикат ленты и поиска, целиком в SQL запроса:

- `visibility = PUBLIC`;
- `processing_status = READY`;
- `listed_in_feed = true`;
- `moderation_status = CLEAR`;
- `deleted_at IS NULL`.

Частичный индекс с тем же предикатом ускоряет выборку и сам по себе строки не скрывает. Запрос обязан повторять предикат. Поиск добавляет сравнение текста и отдельной таблицы не имеет. `UNLISTED` и `PRIVATE` поиск не возвращает.

`HIDDEN_FROM_FEED` убирает ролик из ленты и поиска. Прямая ссылка `PUBLIC` или `UNLISTED` открывается, если нет `PLAYBACK_BLOCKED` и нет `deleted_at`.

`PLAYBACK_BLOCKED` запрещает воспроизведение всем обычным пользовательским API: владельцу, модератору и `SUPER_ADMIN` тоже. Смена `visibility` или `listed_in_feed` блок не снимает. Процесса «смотреть заблокированное для разбора жалобы» в MVP нет.

Сортировка ленты: `published_at DESC NULLS LAST`, затем `created_at DESC`, `id DESC`. Повторный переход в `PUBLIC` дату не обновляет и место в ленте не поднимает.

### Машина модерации

Переход и строка `video_moderation_actions` пишутся в одной транзакции. Другие переходы отклоняются.

| Действие | Кто | Из | В |
| --- | --- | --- | --- |
| `HIDE_FROM_FEED` | `MODERATOR`, `SUPER_ADMIN` | `CLEAR` | `HIDDEN_FROM_FEED` |
| `RESTORE_TO_FEED` | `MODERATOR`, `SUPER_ADMIN` | `HIDDEN_FROM_FEED` | `CLEAR` |
| `BLOCK_PLAYBACK` | `SUPER_ADMIN` | `CLEAR` или `HIDDEN_FROM_FEED` | `PLAYBACK_BLOCKED` |
| `UNBLOCK_PLAYBACK` | `SUPER_ADMIN` | `PLAYBACK_BLOCKED` | `CLEAR` |

`UNBLOCK_PLAYBACK` всегда возвращает `CLEAR`. Если до блока ролик был скрыт из ленты, скрытие после разблокировки нужно поставить снова. Мягкое удаление этим автоматом не кодируется и `deleted_at` не выставляет.

### Обработка и выдача файла

`processing_status` не заменяет модерацию.

Редакция DB-019 от 2026-12-07: до `READY` пользовательский playback URL не выдаётся никому, включая владельца. Владелец видит метаданные и статус, может отменить загрузку и удалить видео. Участники комнаты видят статус размещённого ролика без URL файла. После `READY` подпись выдаётся только если `canView` разрешает просмотр и ролик не удалён и не `PLAYBACK_BLOCKED`. `canView` владельца до `READY` разрешает метаданные и управление, но не подпись на чтение. Подпись берёт `RENDITION`, `THUMBNAIL` и `POSTER`. Отдельного пользовательского маршрута оригинала в MVP нет. Норматив загрузки — [video-upload-storage.md](video-upload-storage.md).

При ошибке до появления объекта в R2 строка видео остаётся, статус становится `FAILED`, строки в `video_files` может не быть. Повтор обработки той же строки возможен, только если оригинал пригоден. Пока обработка этой строки идёт, второй запуск той же операции отклоняется. Повторная обработка `READY` в MVP не входит.

Загрузка и транскодинг не выполняются внутри HTTP-обработчика. API не принимает тело видеофайла. Ключ объекта генерирует сервер. Имя файла пользователя ключом не является.

### Функция canView

Псевдокод нормативен для API. `actor` — аутентифицированный пользователь или аноним (`null`). Глобальная роль в функцию не подставляется. Заблокированный аккаунт до этой функции не доходит; проверка ниже остаётся второй линией.

```text
canView(actor, video, context):
  if actor is not null and actor.disabled_at is not null:
    return deny
  if video.deleted_at is not null:
    return deny
  if video.moderation_status = PLAYBACK_BLOCKED:
    return deny

  if context is room(roomId):
    return roomGrant(actor, roomId, video)

  if context is feed or search:
    return video passes the feed predicate

  if actor is not null and actor.id = video.owner_id:
    return allow

  if video.processing_status ≠ READY:
    return deny

  if video.visibility in (PUBLIC, UNLISTED):
    return allow

  return exists roomId where roomGrant(actor, roomId, video)

roomGrant(actor, roomId, video):
  if actor is null:
    return deny
  if video.deleted_at is not null:
    return deny
  if video is not placed in roomId:
    return deny
  if actor.id = rooms.owner_id:
    return allow
  if actor is not a member of roomId:
    return deny
  if a room_video_restrictions row exists for (roomId, video.id, actor.id):
    return deny
  return allow
```

Следствия:

- Ограничение комнаты действует на списки этой комнаты, её плейлисты и воспроизведение в её контексте. Оно не отменяет прямой `PUBLIC` или `UNLISTED` и не действует в другой комнате.
- Прямой маршрут приватного видео не принимает `roomId` от клиента. Сервер сам ищет комнату, где `roomGrant` истинен. Подмена `roomId`, `videoId` или `playlistId` доступ не открывает. Прямой playback и комнатный playback остаются разными маршрутами (DB-009, VIDEO-017).
- Истинный `canView` до `READY` не выдаёт playback URL. Подпись на чтение требует `READY` дополнительно к праву просмотра (DB-019, редакция 2026-12-07).
- Если в контексте комнаты видео не размещено, ответ — отсутствие ресурса, даже когда то же видео публично по прямой ссылке.
- Строка `playlist_videos` — порядок, не право. Каждый ролик проходит `canView`. Публичный плейлист не раскрывает название, описание и файл чужого `PRIVATE`: элемент пропускается или показывается как недоступный без данных видео.
- Комнатный маршрут не подменяет `roomGrant` публичностью и не подменяет его тем, что пользователь владеет видео. Владелец видео, ограниченный как участник, в этой комнате ролик не видит. Прямой маршрут владельца при этом сохраняется, если ролик не удалён и не `PLAYBACK_BLOCKED`.
- Нет права на чужой скрытый объект — ответ 404 без названия и состава. Изменение без права на изменение — 403.
- Аноним допускается только на прямой `PUBLIC` или `UNLISTED` либо в ленту по предикату, и только при `READY`, без блока и без `deleted_at`. Комнаты, комментарии, лайки и закладки требуют аутентификацию.
- `PUBLIC` и `UNLISTED` не обходят `PLAYBACK_BLOCKED` и не обходят мягкое удаление.

```mermaid
flowchart TD
  start[Запрос видео] --> disabled{Актор заблокирован}
  disabled -->|да| denied[Отказ]
  disabled -->|нет| deleted{deleted_at задан}
  deleted -->|да| denied
  deleted -->|нет| block{PLAYBACK_BLOCKED}
  block -->|да| denied
  block -->|нет| context{Контекст}
  context -->|лента или поиск| feed[PUBLIC, READY, listed_in_feed, CLEAR, deleted_at пуст]
  context -->|комната| room[roomGrant: владелец комнаты или участник без запрета]
  context -->|прямой| who{Субъект}
  who -->|владелец видео| allow[Разрешить]
  who -->|не владелец| ready{READY}
  ready -->|нет| denied
  ready -->|PUBLIC или UNLISTED| allow
  ready -->|PRIVATE| grant{Есть roomGrant хотя бы в одной комнате}
  grant -->|да| allow
  grant -->|нет| denied
```

Комментарий создаётся, только если `canView` истинен, `comments_enabled = true` и автор аутентифицирован. Лайк требует того же права просмотра и не требует `comments_enabled`. Закладка создаётся при `canView`.

## Таблицы

### 1. users

Аккаунт. Глобальная роль, почта, пароль, блокировка входа и аватар живут здесь.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `email` | `TEXT` | нет | | trim + lower, уникален |
| `email_verified_at` | `TIMESTAMPTZ` | да | | `NULL`, пока почта не подтверждена |
| `password_hash` | `TEXT` | нет | | Только хеш Argon2id |
| `display_name` | `TEXT` | нет | | 1–60 символов |
| `global_role` | `global_role` | нет | `USER` | |
| `disabled_at` | `TIMESTAMPTZ` | да | | `NULL` — вход разрешён. Иначе аутентификация и сессии запрещены |
| `avatar_bucket` | `TEXT` | да | | Вместе с тремя колонками ниже: все `NULL` или все заданы |
| `avatar_storage_key` | `TEXT` | да | | Ключ объекта, не URL |
| `avatar_mime_type` | `TEXT` | да | | `image/%` |
| `avatar_byte_size` | `BIGINT` | да | | `>= 0`, если аватар задан |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |

Удаления строки пользователя в MVP нет. Внешние ключи владельца стоят `ON DELETE RESTRICT`. `disabled_at` видео и комнаты не удаляет и владельца не меняет.

Блокировку ставит и снимает только `SUPER_ADMIN`. Последнего `SUPER_ADMIN` заблокировать нельзя: та же транзакция и тот же advisory lock, что у смены роли. В транзакции установки `disabled_at` все его строки `REFRESH` получают `revoked_at`. Снятие блокировки обнуляет `disabled_at` и не делает отозванные refresh снова действительными: нужен новый вход. Отказ входа при блокировке выглядит так же, как отказ при неверном пароле.

Ключ аватара генерирует сервер: `avatars/{user_uuid}/{object_uuid}`. Префикс не пересекается с `videos/`. Чтение — подписанный URL на 5 минут после того, как API уже имеет право показать этого пользователя на ответе. Постоянного URL нет.

### 2. auth_tokens

Хеши одноразовых секретов существующего пользователя: подтверждение почты, сброс пароля и refresh-токен сессии. Сырой секрет в базе не хранится. Приглашение в комнату здесь не хранится: получателя может ещё не быть, а `user_id` обязателен.

Отдельная таблица сессий не вводится. Refresh использует ту же модель одноразового хеша. `family_id` связывает ротации одной сессии и даёт отзыв без второй таблицы.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `user_id` | `UUID` | нет | | FK → `users.id` `ON DELETE CASCADE` |
| `token_hash` | `TEXT` | нет | | SHA-256 hex, 64 символа, уникален |
| `token_type` | `auth_token_type` | нет | | |
| `family_id` | `UUID` | да | | Задан только у `REFRESH`. Не FK |
| `expires_at` | `TIMESTAMPTZ` | нет | | Строго позже `created_at` |
| `used_at` | `TIMESTAMPTZ` | да | | `NULL`, пока токен не употреблён |
| `revoked_at` | `TIMESTAMPTZ` | да | | Только у `REFRESH`. Отзыв семейства или выход |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Проверка хеша идёт за постоянное время. Для почты и сброса пароля успех — одно обновление `SET used_at = now() WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`. Ноль строк — отказ.

Сроки почтового подтверждения и сброса пароля этим документом числом не фиксируются. Сроки сессии фиксируются ниже.

### Сессия

Константы приложения:

- access JWT — 15 минут;
- refresh — 30 дней с момента выпуска конкретной строки;
- cookie refresh: `HttpOnly`, путь ограничен маршрутами выпуска, ротации и отзыва. Локально `SameSite=Lax` без `Secure`. В production `Secure`, `SameSite=None` и `Partitioned`, потому что хосты `*.up.railway.app` — разные sites.

Access JWT передаётся заголовком `Authorization` и в базе не хранится. В claims входят `sub` пользователя и `fam` семейства, `iat` и `exp`. Глобальная роль в токене правом не является: она читается из `users` на каждом защищённом запросе.

Вход создаёт новый `family_id`, хеш refresh и access JWT. У пользователя может быть несколько семейств, по одному на устройство.

Ротация в одной транзакции:

1. Найти строку по хешу с `token_type = REFRESH` и заблокировать её `FOR UPDATE`.
2. Если строки нет — отказ.
3. Если `revoked_at` задан, пользователь имеет `disabled_at` или срок истёк — отказ. При непустом `disabled_at` дополнительно отозвать незакрытые refresh этого пользователя.
4. Если `used_at` уже задан — это повтор после ротации. Выставить `revoked_at = now()` всем строкам семейства, где он пуст, и отказать. Второго шанса и льготного окна нет.
5. Иначе выставить текущей строке `used_at = now()` и вставить новую строку того же `family_id` с новым хешем и новым сроком в 30 дней.

Частичный уникальный индекс разрешает только одну строку семейства с пустыми `used_at` и `revoked_at`. Два параллельных refresh одного и того же токена сериализуются блокировкой. Победитель ротирует токен. Проигравший видит `used_at` и гасит всё семейство. Клиент отправляет ротацию по одному.

Выход выставляет `revoked_at` всем строкам семейства. Выход со всех устройств делает это для всех `REFRESH` пользователя. Блокировка аккаунта делает то же в транзакции `disabled_at`.

Каждый защищённый запрос:

1. проверяет подпись и `exp` access JWT;
2. читает пользователя по `sub`;
3. отклоняет запрос, если пользователя нет или `disabled_at` задан;
4. отклоняет запрос, если в `family_id` из claims нет строки `REFRESH` с пустыми `used_at` и `revoked_at` и с `expires_at > now()`.

Поэтому заблокированный пользователь теряет доступ к API сразу, не дожидаясь конца 15 минут. Выход гасит access тем же условием. Роль для авторизации берётся из строки пользователя, прочитанной на этом запросе.

Маршруты, которые принимают refresh-cookie, сверяют `Origin` со списком разрешённых источников. Секрет подписи JWT лежит только в серверном окружении.

### 3. videos

Видео существует само по себе. Комната и плейлист на него ссылаются.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ и секрет ссылки `UNLISTED` |
| `owner_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT`. Не меняется |
| `title` | `TEXT` | нет | | 1–200 символов. Демо-UI режет на 80; база шире |
| `description` | `TEXT` | нет | `''` | 0–5000 символов |
| `visibility` | `video_visibility` | нет | `PRIVATE` | |
| `processing_status` | `video_processing_status` | нет | `UPLOADING` | |
| `moderation_status` | `video_moderation_status` | нет | `CLEAR` | |
| `listed_in_feed` | `BOOLEAN` | нет | `false` | Желание владельца попасть в ленту |
| `comments_enabled` | `BOOLEAN` | нет | `true` | |
| `published_at` | `TIMESTAMPTZ` | да | | Ставит триггер при первом `PUBLIC`. Дальше неизменно |
| `view_count` | `BIGINT` | нет | `0` | Кэш числа учтённых `video_views` |
| `deleted_at` | `TIMESTAMPTZ` | да | | Мягкое удаление. Однажды заданное значение не снимается |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |

Категории видео в таблице нет.

`published_at` клиентом не задаётся. Триггер при вставке или обновлении, когда `visibility` становится `PUBLIC`, а дата ещё пуста, записывает `now()`. Переход в `PRIVATE` или `UNLISTED` дату не стирает и не сдвигает. Пока видео ни разу не было `PUBLIC`, колонка остаётся `NULL`.

Пользовательское удаление описано в разделе мягкого удаления. Физический `DELETE FROM videos` действием API не является.

### 4. video_files

Метаданные оригинала, обработанных версий, превью и обложки. Байты лежат в одном приватном bucket Cloudflare R2.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE RESTRICT` |
| `kind` | `video_file_kind` | нет | | |
| `bucket` | `TEXT` | нет | | Имя bucket, не URL |
| `storage_key` | `TEXT` | нет | | 1–1024 символа, без `..`, без `://`, не с `/` |
| `byte_size` | `BIGINT` | нет | | `>= 0` |
| `mime_type` | `TEXT` | нет | | `video/%` для `ORIGINAL` и `RENDITION`; `image/%` для `THUMBNAIL` и `POSTER` |
| `width_px` | `INTEGER` | да | | Оба размера либо заданы и `> 0`, либо оба `NULL` |
| `height_px` | `INTEGER` | да | | |
| `codec` | `TEXT` | да | | У изображений только `NULL` |
| `duration_ms` | `INTEGER` | да | | У видео `NULL` или `>= 0`. У изображений только `NULL` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Уникальность `(bucket, storage_key)`. Частичные уникальные индексы: не больше одного `ORIGINAL`, одного `THUMBNAIL` и одного `POSTER` на видео. `RENDITION` может быть несколько.

Ключ генерирует сервер: `videos/{video_uuid}/{file_uuid}`. Колонки публичного URL нет. Подпись на чтение любого файла этого видео, включая превью и обложку, выдаётся на 5 минут только когда `canView` истинен. Пока статус не `READY`, этого недостаточно: подпись получает только владелец. Удалённое видео и `PLAYBACK_BLOCKED` подпись не получают, потому что `canView` для них уже ложен и исключения по роли нет.

Замена превью или обложки в одной транзакции удаляет старую строку и вставляет новую либо обновляет ключ той же строки. Старый объект R2 убирает будущая очистка, не запрос пользователя.

Верхняя граница размера загрузки — настройка API до подписи на запись. Демо ограничивает файл 2 ГБ; это ориентир константы, не ограничение PostgreSQL.

### 5. rooms

Комната с одним владельцем. Колонки видимости нет: все комнаты MVP приватные. Публичность принадлежит видео. Публичные комнаты демо в эту таблицу не переносятся.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `owner_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT`. Не меняется |
| `title` | `TEXT` | нет | | 1–80 символов |
| `description` | `TEXT` | нет | `''` | 0–400 символов |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |

Удаление комнаты каскадом снимает членства, приглашения, размещения и комнатные плейлисты. Личные плейлисты не задеваются: у них `room_id` пуст. Видео как объекты остаются.

### 6. room_members

Участник, который не является владельцем комнаты. Владелец определяется только `rooms.owner_id`. Триггер запрещает вставить владельца в эту таблицу.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Суррогатный первичный ключ |
| `room_id` | `UUID` | нет | | FK → `rooms.id` `ON DELETE CASCADE` |
| `user_id` | `UUID` | нет | | FK → `users.id` `ON DELETE CASCADE` |
| `role` | `room_member_role` | нет | | `VIEWER` или `EDITOR` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Уникальность `(room_id, user_id)`. Повторное принятие приглашения вторую строку не создаёт. Менять `role` может только владелец комнаты.

Для чтения `VIEWER` и `EDITOR` равны, кроме действий из матрицы выше. Роль не обходит персональный запрет. Удаление участника удаляет его `room_video_restrictions` и не удаляет `room_videos`, даже если `added_by_id` указывает на него.

### 7. room_invitations

Приглашение по нормализованному email, в том числе человеку, которого ещё нет в `users`. Email не является внешним ключом на `users.email`.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `room_id` | `UUID` | нет | | FK → `rooms.id` `ON DELETE CASCADE` |
| `email` | `TEXT` | нет | | Нормализован так же, как `users.email` |
| `invited_by_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT`. Всегда владелец комнаты |
| `granted_role` | `room_member_role` | нет | `VIEWER` | Владелец может записать `EDITOR` |
| `status` | `invitation_status` | нет | `PENDING` | |
| `token_hash` | `TEXT` | нет | | SHA-256 hex, уникален |
| `expires_at` | `TIMESTAMPTZ` | нет | | `created_at + interval '7 days'` |
| `accepted_at` | `TIMESTAMPTZ` | да | | |
| `accepted_by_id` | `UUID` | да | | FK → `users.id` `ON DELETE RESTRICT` |
| `revoked_at` | `TIMESTAMPTZ` | да | | |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Срок 7 дней задаёт приложение при вставке. `CHECK` требует только `expires_at > created_at`: два вызова `now()` в одной вставке не обязаны совпасть до микросекунды, поэтому равенство «ровно 7 дней» ограничением базы не записывается.

Токен недействителен, если статус не `PENDING`, хеш не совпал, `expires_at <= now()` или почта принимающего не подтверждена и не равна email приглашения. Просроченная строка со статусом `PENDING` тоже недействительна. Ответ один: «приглашение недействительно».

Дальше:

- Чужой email принять нельзя, даже если токен известен.
- После успеха статус `ACCEPTED`, заполняются `accepted_at` и `accepted_by_id`. Повтор токена членство не создаёт и снятое членство не восстанавливает.
- Если членство уже есть, вторая строка `room_members` не вставляется. Приглашать владельца или текущего участника API не должен.
- Отзыв непринятого приглашения переводит `PENDING` в `REVOKED` и ставит `revoked_at`.
- Удаление участника снимает строку `room_members` и переводит его приглашения этой комнаты из `PENDING` и `ACCEPTED` в `REVOKED`. Старый токен доступ не возвращает.
- Активное приглашение пары `(room_id, email)` — строка `PENDING` с `expires_at > now()`. Второй активной строки быть не должно.

Новая отправка сериализуется так:

```text
BEGIN
SELECT id, expires_at
FROM room_invitations
WHERE room_id = $room AND email = $email AND status = 'PENDING'
FOR UPDATE;

if a row exists and expires_at > now():
  reject
if a row exists and expires_at <= now():
  set status = EXPIRED
INSERT the new invitation with expires_at = created_at + interval '7 days'
COMMIT
```

Частичный уникальный индекс по `(room_id, email) WHERE status = 'PENDING'` не даёт вставить второй `PENDING`, если два транзакционных пустых чтения обошли блокировку. `now()` в предикат индекса не входит: PostgreSQL требует неизменяемое выражение.

Согласованность статусов держит CHECK:

- `PENDING`: `accepted_at`, `accepted_by_id` и `revoked_at` пусты;
- `ACCEPTED`: `accepted_at` и `accepted_by_id` заданы, `revoked_at` пуст;
- `REVOKED`: `revoked_at` задан; поля принятия либо оба пусты, либо оба заданы;
- `EXPIRED`: приглашение не принято и не отозвано, `accepted_at` и `revoked_at` пусты.

Для `REVOKED` после уже случившегося принятия `accepted_at` сохраняется. Принятие выполняется в транзакции с `SELECT … FOR UPDATE` по строке приглашения.

### 8. room_videos

Факт размещения видео в комнате. Одно видео может лежать в нескольких комнатах. В одной комнате — один раз.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `room_id` | `UUID` | нет | | FK → `rooms.id` `ON DELETE CASCADE` |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE` |
| `added_by_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT`. Не ссылка на `room_members` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Уникальность `(room_id, video_id)`.

Триггер `room_videos_place_rules` перед вставкой и перед сменой `room_id`, `video_id` или `added_by_id` блокирует видео, затем комнату, затем при необходимости членство:

- видео существует, `deleted_at` пуст и статус не `PLAYBACK_BLOCKED`;
- `added_by_id = videos.owner_id`;
- этот пользователь — `rooms.owner_id` либо участник с ролью `EDITOR`.

Своё видео в статусе `UPLOADING`, `PROCESSING` или `FAILED` размещать можно. Чужое видео нельзя, даже если актёр может его смотреть. Будущее разрешение класть чужие публичные ролики потребует заменить этот триггер.

Триггер проверяет вставку и смену ключей размещения. `DELETE` строки он не классифицирует: PostgreSQL не знает, кто вызвал запрос. Право снять размещение остаётся правилом API из матрицы комнаты. То же разделение у приглашения: триггер требует, чтобы `invited_by_id` был владельцем комнаты, а API записывает в это поле пользователя из сессии, не id из тела запроса.

`added_by_id` не обнуляется при выходе редактора. Поэтому удаление пользователя, который что-то разместил, упирается в `RESTRICT`, пока строки размещения существуют. Это согласовано с тем, что удаления аккаунта нет.

Три операции:

1. Удалить участника. Размещения остаются.
2. Снять размещение. Удаляется строка `room_videos`. Видео остаётся. Своё размещение снимает владелец видео. Любое размещение комнаты снимает владелец комнаты. Редактор чужое размещение не снимает.
3. Мягко удалить видео. Строка `videos` остаётся с `deleted_at`. Триггер удаления снимает все размещения этого ролика. Это не то же самое, что снять ролик из одной комнаты.

Снятие размещения каскадом удаляет ограничения этой пары и триггером удаляет элементы комнатных плейлистов этой комнаты для этого видео. Личные плейлисты при одном только снятии размещения не трогает.

### 9. room_video_restrictions

Персональный запрет внутри одной комнаты. Пока строки нет, участник видит все видео комнаты. Разрешение отдельной строкой не хранится.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `room_id` | `UUID` | нет | | Часть двух составных FK |
| `video_id` | `UUID` | нет | | Часть составного FK на размещение |
| `user_id` | `UUID` | нет | | Часть составного FK на участника |
| `created_by_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Уникальность `(room_id, video_id, user_id)`.

Составные внешние ключи, оба `ON DELETE CASCADE` и `ON UPDATE RESTRICT`, добавляются сырым SQL:

- `(room_id, user_id)` → `room_members (room_id, user_id)`;
- `(room_id, video_id)` → `room_videos (room_id, video_id)`.

Одиночные FK только на `room_id`, `video_id` или `user_id` не добавляются: они дублировали бы каскад и не доказывали бы пару. Запрет можно повесить только на участника. Владелец комнаты этой таблицей не ограничивается.

Триггер требует `created_by_id = rooms.owner_id`. API записывает в `created_by_id` пользователя из сессии. Вместе эти два правила не дают редактору создать запрет. Удаление строки запрета триггер не разбирает: его разрешает только API владельца комнаты.

Удаление участника или размещения удаляет запрет. Новое членство само запрет не восстанавливает.

Запрет читают только комнатные списки, комнатные плейлисты и комнатное воспроизведение. Прямой доступ к `PUBLIC` или `UNLISTED` и другая комната эту строку не применяют.

### 10. playlists

Одна таблица на личную подборку и на подборку комнаты. Папок и вложенности нет.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `owner_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT`. Создатель |
| `room_id` | `UUID` | да | | FK → `rooms.id` `ON DELETE CASCADE`. `NULL` — личный плейлист |
| `title` | `TEXT` | нет | | 1–80 символов |
| `description` | `TEXT` | нет | `''` | 0–400 символов |
| `visibility` | `playlist_visibility` | нет | `PRIVATE` | |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |

`room_id` после вставки не меняется.

Если `room_id` задан, видеть плейлист можно по праву комнаты. Своего ACL у него нет. `visibility` обязан быть `PRIVATE`: CHECK не даёт прочитать публичность плейлиста как публичность комнаты. Меняют такой плейлист владелец комнаты и `EDITOR`. `VIEWER` его не меняет.

Если `room_id` пуст, плейлист видит создатель. `UNLISTED` и `PUBLIC` открывают перечень плейлиста, не сами ролики. Каждый элемент проходит `canView`. Публичность плейлиста не даёт смотреть приватное видео и не раскрывает его метаданные.

Личный плейлист может ссылаться на своё видео и на чужое, которое владелец мог смотреть в момент добавления. Позже право может исчезнуть: строка остаётся, воспроизведение запрещается. Удалённое видео в плейлист не добавляется, а при мягком удалении уже лежащие элементы удаляются.

### 11. playlist_videos

Элемент плейлиста. Одно видео входит во много плейлистов и в каждый — один раз.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `playlist_id` | `UUID` | нет | | FK → `playlists.id` `ON DELETE CASCADE` |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE` |
| `position` | `INTEGER` | нет | | `>= 0`. Пропуски допустимы, уникальности позиции нет |
| `added_by_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Уникальность `(playlist_id, video_id)`. Порядок чтения: `ORDER BY position, created_at, id`.

Составной FK на `room_videos` здесь не используется. У личного элемента нет комнаты, а `MATCH SIMPLE` пропускает проверку, если хотя бы одна колонка ключа пуста. Отдельная таблица только комнатных элементов расколола бы модель. Гарантию держит триггер `playlist_videos_same_room`: у личного плейлиста элемент допустим, у комнатного в `room_videos` должна быть пара `(room_id плейлиста, video_id)`.

Проверки `EXISTS` недостаточно. При `READ COMMITTED` одна транзакция может увидеть размещение, вторая — удалить его и зафиксироваться, а первая после этого вставит элемент. Триггер поэтому берёт блокировки в постоянном порядке:

1. `videos` — `FOR SHARE`, и отказ, если `deleted_at` задан;
2. `playlists` — `FOR SHARE`;
3. для комнатного плейлиста `room_videos` — `FOR SHARE`.

`DELETE` размещения ждёт эту разделяемую блокировку. После фиксации вставки срабатывает триггер снятия размещения и убирает комнатный элемент. Если размещение удалили раньше, `FOR SHARE` строку не находит и вставка падает. Приложение либо не берёт свои блокировки до `INSERT`, либо берёт их в том же порядке. Блокировка `room_videos` раньше `videos` даёт взаимное ожидание с мягким удалением.

Обратный триггер после `DELETE` строки `room_videos` удаляет элементы плейлистов той же комнаты с этим `video_id`. Личные плейлисты он не трогает. Их убирает мягкое удаление видео, отдельным удалением всех `playlist_videos` этого ролика.

Prisma кросс-табличную гарантию не выражает. Обязательный `room_id` на элементе не вводится.

### 12. video_comments

Комментарий принадлежит видео, не комнате. Одной ленты на все комнаты достаточно. Ограничение комнаты не создаёт второй набор комментариев: кто не проходит `canView`, тот ленту не читает.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE`. Не меняется |
| `author_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT` |
| `parent_id` | `UUID` | да | | Ответ. Не меняется после вставки |
| `body` | `TEXT` | нет | | 1–4000 символов. После удаления или скрытия текст в базе остаётся, API его не отдаёт |
| `timecode_seconds` | `INTEGER` | да | | `NULL` или `>= 0` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `deleted_at` | `TIMESTAMPTZ` | да | | Мягкое удаление автором. `NULL` или не раньше `created_at`. Не снимается |
| `hidden_at` | `TIMESTAMPTZ` | да | | Скрытие модератором. Вместе с `hidden_by_id`: оба пусты или оба заданы |
| `hidden_by_id` | `UUID` | да | | FK → `users.id` `ON DELETE RESTRICT` |

Автор может править свой `body`, пока оба таймстампа пусты. Окна по времени нет. Автор выставляет `deleted_at`. `MODERATOR` и `SUPER_ADMIN` выставляют `hidden_at` и свой `hidden_by_id`. API пишет `hidden_by_id` из сессии. Триггер дополнительно читает `users.global_role` этого id и принимает только `MODERATOR` или `SUPER_ADMIN`. Владелец комнаты и владелец видео чужой комментарий этими правами не получают. Если у того же человека есть глобальная роль модератора, скрытие идёт от роли, не от комнаты. После `deleted_at` или `hidden_at` триггер отклоняет смену `body` и таймкода.

Оба таймстампа после установки неизменны. Скрытый комментарий можно дополнительно пометить авторским `deleted_at`, и наоборот. Для API достаточно любого из двух: текста нет. Если у такого корня есть живой ответ, корень возвращается заглушкой без текста. Ответ на него создать нельзя.

Составной внешний ключ `(parent_id, video_id) → video_comments (id, video_id)` добавляется сырым SQL, `ON DELETE CASCADE`, `MATCH SIMPLE`. Пока `parent_id` пуст, составная проверка пропускается. Обычный FK `video_id → videos.id` остаётся. Если `parent_id` задан, родитель обязан быть комментарием того же видео. Для этого нужен `UNIQUE (id, video_id)`.

Prisma дополнительно объявляет необязательную связь только по `parent_id` с `ON DELETE CASCADE`. Эта связь не доказывает совпадение видео. Совпадение доказывают сырой составной FK и триггер. `video_id` нельзя включить во вторую связь Prisma: скаляр уже занят связью с `videos`.

`ON DELETE CASCADE` у родителя нужен, чтобы физическое удаление ветки не упиралось в ответы. API физический `DELETE` одного комментария не выполняет. Мягкое удаление FK не вызывает.

Триггер на вставке требует: родитель существует, принадлежит тому же видео, сам не является ответом, не имеет `deleted_at` и не имеет `hidden_at`, комментарий не ссылается на себя. `parent_id` и `video_id` после вставки не меняются.

После мягкого удаления видео строки комментариев остаются и пользовательским API не отдаются, потому что `canView` уже ложен.

### 13. video_bookmarks

Личная закладка. Другие её не видят. Несколько закладок одного человека на одном видео разрешены, в том числе на одной секунде.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `user_id` | `UUID` | нет | | FK → `users.id` `ON DELETE CASCADE` |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE` |
| `timecode_seconds` | `INTEGER` | нет | | `>= 0` |
| `note` | `TEXT` | да | | `NULL` или 1–2000 символов. Пустая строка хранится как `NULL` |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |
| `updated_at` | `TIMESTAMPTZ` | нет | `now()` | |

Потеря доступа строку не удаляет. Список тогда возвращает заметку и таймкод, а название, описание и файл — только при текущем `canView`.

Мягкое удаление видео строку не удаляет, но список закладок такие строки не возвращает вообще: удалённого ролика в выдаче нет. Физическая очистка видео в будущем забирает закладки каскадом.

### 14. video_likes

Одна активная отметка на пару пользователь–видео. Снятие удаляет строку. Повторный лайк создаёт новую строку с новым `created_at`.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `user_id` | `UUID` | нет | | FK → `users.id` `ON DELETE CASCADE`. Часть первичного ключа |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE`. Часть первичного ключа |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

Первичный ключ `(user_id, video_id)`. Число лайков — `COUNT(*)` по `video_id`. Отдельного счётчика на `videos` нет. Анонимного лайка нет. Лайки удалённого видео API не показывает; строки до физической очистки остаются.

### 15. video_views

Учтённый просмотр, включая повторные за пределами окна. Это не показ карточки и не открытие страницы.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE CASCADE` |
| `user_id` | `UUID` | да | | FK → `users.id` `ON DELETE RESTRICT`. В MVP триггер требует значение |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

`user_id` оставлен допускающим `NULL`, чтобы будущее решение об анонимах не меняло тип колонки. Пока такого решения нет, триггер отклоняет `NULL`. `ON DELETE RESTRICT` заменяет прежний `SET NULL`: обнуление превращало бы событие в анонимную строку. Удаления аккаунта всё равно нет.

Правила учёта:

- клиент сообщает не меньше 3 секунд реального воспроизведения;
- в этот момент `canView` истинен;
- зритель не владелец видео;
- зритель аутентифицирован;
- страница, карточка и старт без порога строку не создают;
- анонимная вставка не выполняется.

Транзакция записи берёт `pg_advisory_xact_lock` по паре `(user_id, video_id)`, смотрит последнюю строку этой пары и вставляет новую только если с неё прошло не меньше 30 минут. В той же транзакции выполняется `UPDATE videos SET view_count = view_count + 1 WHERE id = $video`. Прибавлять единицу в памяти приложения нельзя. Уникальный индекс на пару не создаётся: он запретил бы законный повтор через 30 минут. IP и user-agent в таблицу не пишутся.

Триггер дублирует отказы, которые не требуют полного `canView`: пустой `user_id`, просмотр владельца, `deleted_at`, `PLAYBACK_BLOCKED`. Комнатный доступ остаётся обязанностью API.

Просмотры удалённого видео в API не выдаются. `view_count` на скрытой строке не пересчитывается вниз.

### 16. video_moderation_actions

Журнал переходов статуса модерации. Строки не обновляются, и API их не удаляет.

| Колонка | Тип | NULL | По умолчанию | Примечание |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | нет | `gen_random_uuid()` | Первичный ключ |
| `video_id` | `UUID` | нет | | FK → `videos.id` `ON DELETE RESTRICT` |
| `actor_id` | `UUID` | нет | | FK → `users.id` `ON DELETE RESTRICT` |
| `action` | `moderation_action` | нет | | |
| `from_status` | `video_moderation_status` | нет | | |
| `to_status` | `video_moderation_status` | нет | | Не равен `from_status` |
| `reason` | `TEXT` | да | | `NULL` или 1–2000 символов |
| `created_at` | `TIMESTAMPTZ` | нет | `now()` | |

`RESTRICT` не даёт случайному физическому удалению видео уничтожить журнал. Мягкое удаление журнал не трогает: строка видео остаётся, и FK не срабатывает. Скрытие из ленты и блокировка воспроизведения — разные значения `action`.

## Выдача из R2

Все объекты MVP, включая `PUBLIC`, превью, обложки и аватары, лежат в одном приватном bucket. Постоянный публичный URL не выдаётся и в схеме не хранится. CDN и второй bucket отложены.

Подпись на чтение живёт 5 минут. Для файла видео она выдаётся только после `canView` и правил готовности. Для аватара — только вместе с ответом, который этот аватар имеет право показать.

Уже выданная ссылка может открыть объект до своего `exp`, даже если доступ отозвали, видео мягко удалили или воспроизведение заблокировали. Новые подписи после этого не выпускаются. Немедленное гашение потребует отдельного прокси или другого механизма; в MVP его нет.

## Ограничения целостности и индексы

Prisma ORM 7.10 не описывает все ограничения PostgreSQL. Это сверено с матрицей Prisma ORM v7: `CHECK` в схеме по-прежнему «Not yet», частичные индексы с 7.4 идут через preview `partialIndexes`.

Один скаляр Prisma допускает только в одной связи. Поэтому:

- `room_video_restrictions.room_id` нельзя одновременно указать в связях на `room_members` и на `room_videos`. Обе составные связи в `schema.prisma` не объявляются. Колонки и уникальность описываются в модели, оба FK добавляет сырой SQL. Дублировать `room_id` второй колонкой нельзя: значения разойдутся.
- `video_comments.video_id` занят связью с `videos`. Составной FK родителя в Prisma не объявляется. В схеме остаётся связь родителя только по `parent_id`, `ON DELETE CASCADE`. Совпадение видео добавляют сырой составной FK и триггер. `MATCH FULL` не использовать: он потребовал бы `parent_id NOT NULL` и сломал бы корневые комментарии.

`prisma migrate dev` не видит сырые FK, `CHECK` и триггеры и может сгенерировать их `DROP`. После каждой будущей миграции SQL просматривается на эти операторы по именам из списков ниже. Частичные индексы, описанные в схеме через preview, этим просмотром не заменяются.

На PostgreSQL 18.7 после всех миграций репозитория `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` предлагает только три оператора: `DROP CONSTRAINT` для `room_video_restrictions_member_fk`, `room_video_restrictions_placement_fk` и `video_comments_parent_video_fk`. Причина в том, что Prisma видит внешние ключи, но эти три составных ключа в `schema.prisma` не описаны: один скаляр нельзя включить в две связи. Это не лишние ключи и не дефект миграции. Этот diff не применяется. `prisma db push` не используется. Новая миграция, в которой Prisma сгенерировал `DROP CONSTRAINT` для любого из этих трёх имён, не коммитится, пока эти строки не удалены. То же правило действует для `DROP` существующих `CHECK` и триггеров, даже если текущий diff их не показывает: Prisma их по-прежнему не моделирует.

Порядок сортировки `DESC` и `NULLS LAST` язык схемы Prisma не выражает. Индекс ленты хранит колонки `(published_at, created_at, id)`. Запрос сам задаёт `published_at DESC NULLS LAST, created_at DESC, id DESC`.

| Механизм | В `schema.prisma` | Как попадёт в базу |
| --- | --- | --- |
| Первичный ключ, обычный `UNIQUE`, обычный индекс, FK из непересекающихся скаляров | Да | Prisma Migrate |
| Частичный индекс | Да, `previewFeatures = ["partialIndexes"]` | Prisma Migrate, предикат через `where: raw(...)` |
| Составные FK ограничений и родителя комментария | Нет | Сырой SQL |
| `CHECK` | Нет | Сырой SQL |
| Триггер | Нет | Сырой SQL |

### CHECK

| Имя | Смысл |
| --- | --- |
| `users_email_normalized_chk` | `email = lower(btrim(email))`, длина 3–254, есть `@` |
| `users_display_name_length_chk` | длина 1–60 |
| `users_password_hash_length_chk` | длина от 20 до 500 |
| `users_disabled_at_chk` | `disabled_at` пуст или не раньше `created_at` |
| `users_avatar_chk` | четыре колонки аватара все пусты, либо все заданы: MIME `image/%`, размер `>= 0`, ключ 1–1024 символа без `..`, без `://` и без ведущего `/` |
| `auth_tokens_hash_chk` | `token_hash` — 64 символа hex |
| `auth_tokens_expiry_chk` | `expires_at > created_at` |
| `auth_tokens_used_at_chk` | `used_at` пуст или не раньше `created_at` |
| `auth_tokens_revoked_at_chk` | `revoked_at` пуст или не раньше `created_at` |
| `auth_tokens_type_shape_chk` | у `REFRESH` задан `family_id`; у почты и сброса пароля `family_id` и `revoked_at` пусты |
| `videos_title_length_chk` | длина 1–200 |
| `videos_description_length_chk` | длина 0–5000 |
| `videos_view_count_chk` | `view_count >= 0` |
| `videos_deleted_at_chk` | `deleted_at` пуст или не раньше `created_at` |
| `video_files_byte_size_chk` | `byte_size >= 0` |
| `video_files_dimensions_chk` | оба размера `NULL` либо оба `> 0` |
| `video_files_kind_media_chk` | `ORIGINAL` и `RENDITION`: MIME `video/%`, длительность пуста или `>= 0`; `THUMBNAIL` и `POSTER`: MIME `image/%`, `duration_ms` и `codec` пусты |
| `video_files_storage_key_chk` | длина 1–1024, нет `..`, нет `://`, не начинается с `/` |
| `rooms_title_length_chk` | длина 1–80 |
| `rooms_description_length_chk` | длина 0–400 |
| `room_invitations_email_normalized_chk` | те же правила, что у `users.email` |
| `room_invitations_hash_chk` | hash как у auth-токена |
| `room_invitations_expires_chk` | `expires_at > created_at` |
| `room_invitations_status_chk` | согласованность статуса и дат из раздела приглашений |
| `playlists_title_length_chk` | длина 1–80 |
| `playlists_description_length_chk` | длина 0–400 |
| `playlists_room_visibility_chk` | `room_id IS NULL OR visibility = 'PRIVATE'` |
| `playlist_videos_position_chk` | `position >= 0` |
| `video_comments_body_length_chk` | длина 1–4000 |
| `video_comments_timecode_chk` | таймкод пуст или `>= 0` |
| `video_comments_deleted_at_chk` | `deleted_at` пуст или не раньше `created_at` |
| `video_comments_hidden_chk` | `hidden_at` и `hidden_by_id` оба пусты либо оба заданы, и `hidden_at >= created_at` |
| `video_bookmarks_timecode_chk` | `timecode_seconds >= 0` |
| `video_bookmarks_note_chk` | заметка пуста или длина 1–2000 |
| `video_moderation_actions_reason_chk` | причина пуста или длина 1–2000 |
| `video_moderation_actions_transition_chk` | `from_status <> to_status` |

Отдельной проверки `video_files_mime_chk` больше нет: её заменил `video_files_kind_media_chk`. `citext` не используется.

### Уникальность

| Имя | Столбцы | Где задаётся |
| --- | --- | --- |
| `users_email_key` | `email` | Prisma `@unique` |
| `auth_tokens_token_hash_key` | `token_hash` | Prisma |
| `auth_tokens_one_active_refresh_key` | `family_id` где `token_type = 'REFRESH' AND used_at IS NULL AND revoked_at IS NULL` | частичный unique, preview |
| `video_files_bucket_storage_key_key` | `(bucket, storage_key)` | Prisma |
| `video_files_one_original_key` | `video_id` где `kind = 'ORIGINAL'` | частичный unique, preview |
| `video_files_one_thumbnail_key` | `video_id` где `kind = 'THUMBNAIL'` | частичный unique, preview |
| `video_files_one_poster_key` | `video_id` где `kind = 'POSTER'` | частичный unique, preview |
| `room_members_room_id_user_id_key` | `(room_id, user_id)` | Prisma. Цель составного FK |
| `room_invitations_token_hash_key` | `token_hash` | Prisma |
| `room_invitations_one_pending_key` | `(room_id, email)` где `status = 'PENDING'` | частичный unique, preview |
| `room_videos_room_id_video_id_key` | `(room_id, video_id)` | Prisma. Цель составного FK |
| `room_video_restrictions_triple_key` | `(room_id, video_id, user_id)` | Prisma |
| `playlist_videos_playlist_id_video_id_key` | `(playlist_id, video_id)` | Prisma |
| `video_comments_id_video_id_key` | `(id, video_id)` | Prisma. Цель составного FK родителя |
| `video_likes` PK | `(user_id, video_id)` | Prisma `@@id` |

Полный `UNIQUE (room_id, email)` на приглашениях нельзя: он запретит новое приглашение после отзыва. Уникален только текущий `PENDING`.

### Составные внешние ключи

| Имя | Ссылка | `ON DELETE` | Где задаётся |
| --- | --- | --- | --- |
| `room_video_restrictions_member_fk` | `(room_id, user_id)` → `room_members (room_id, user_id)` | `CASCADE` | Сырой SQL |
| `room_video_restrictions_placement_fk` | `(room_id, video_id)` → `room_videos (room_id, video_id)` | `CASCADE` | Сырой SQL |
| `video_comments_parent_video_fk` | `(parent_id, video_id)` → `video_comments (id, video_id)` | `CASCADE` | Сырой SQL |

`ON UPDATE` у всех трёх — `RESTRICT`.

```sql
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
```

### ON DELETE

| Родитель | Дочерняя колонка | Действие |
| --- | --- | --- |
| `users.id` | `auth_tokens.user_id` | `CASCADE` |
| `users.id` | `videos.owner_id` | `RESTRICT` |
| `users.id` | `rooms.owner_id` | `RESTRICT` |
| `users.id` | `room_members.user_id` | `CASCADE` |
| `users.id` | `room_invitations.invited_by_id` | `RESTRICT` |
| `users.id` | `room_invitations.accepted_by_id` | `RESTRICT` |
| `users.id` | `room_videos.added_by_id` | `RESTRICT` |
| `users.id` | `room_video_restrictions.created_by_id` | `RESTRICT` |
| `users.id` | `playlists.owner_id` | `RESTRICT` |
| `users.id` | `playlist_videos.added_by_id` | `RESTRICT` |
| `users.id` | `video_comments.author_id` | `RESTRICT` |
| `users.id` | `video_comments.hidden_by_id` | `RESTRICT` |
| `users.id` | `video_bookmarks.user_id` | `CASCADE` |
| `users.id` | `video_likes.user_id` | `CASCADE` |
| `users.id` | `video_views.user_id` | `RESTRICT` |
| `users.id` | `video_moderation_actions.actor_id` | `RESTRICT` |
| `videos.id` | `video_files.video_id` | `RESTRICT` |
| `videos.id` | `video_moderation_actions.video_id` | `RESTRICT` |
| `videos.id` | размещения, элементы плейлистов, комментарии, закладки, лайки, просмотры | `CASCADE` только при физическом `DELETE` строки видео |
| `rooms.id` | членства, приглашения, размещения, `playlists.room_id` | `CASCADE` |
| `room_members (room_id, user_id)` | ограничения | `CASCADE` |
| `room_videos (room_id, video_id)` | ограничения | `CASCADE` |
| `playlists.id` | `playlist_videos.playlist_id` | `CASCADE` |
| `video_comments (id, video_id)` и `video_comments.id` | ответы | `CASCADE` |

Пользовательское удаление видео физический `DELETE` не вызывает. Связи размещений и плейлистов в этот момент снимает триггер мягкого удаления, описанный ниже. `CASCADE` от `videos.id` к ним остаётся для будущей физической очистки, когда строки файлов и журнала уже удалены явно: иначе `RESTRICT` не даст удалить родителя.

Удаление `room_videos` дополнительно чистит комнатные элементы плейлистов триггером.

### Индексы

PostgreSQL сам индекс по колонкам внешнего ключа не строит. Каждая колонка FK имеет ведущую позицию в индексе. Уникальность и первичный ключ тоже индекс; ту же колонку второй раз не индексируем.

| Индекс | Зачем |
| --- | --- |
| `users_email_key` | вход и сравнение с приглашением |
| `auth_tokens_user_id_token_type_idx` | токены пользователя по типу, отзыв всех refresh |
| `auth_tokens_refresh_family_idx` | `(family_id, created_at)` где `token_type = 'REFRESH'` |
| `auth_tokens_one_active_refresh_key` | одно живое refresh-значение семейства и проверка access |
| `videos_owner_id_idx` | видео владельца |
| `videos_public_feed_idx` | частичный `(published_at, created_at, id)` при предикате ленты, включая `deleted_at IS NULL` |
| `videos_deleted_idx` | частичный `(deleted_at)` где `deleted_at IS NOT NULL`, для будущей очистки |
| `video_files_video_id_kind_idx` | файлы ролика |
| `video_files_bucket_storage_key_key` | объект R2 |
| `video_files_one_original_key` | один оригинал |
| `video_files_one_thumbnail_key` | одно превью |
| `video_files_one_poster_key` | одна обложка |
| `rooms_owner_id_idx` | комнаты владельца |
| `room_members_room_id_user_id_key` | членство и составной FK |
| `room_members_user_id_idx` | комнаты пользователя |
| `room_invitations_room_id_idx` | приглашения комнаты |
| `room_invitations_email_idx` | приглашения почты |
| `room_invitations_invited_by_id_idx` | FK |
| `room_invitations_accepted_by_id_idx` | FK |
| `room_invitations_one_pending_key` | одно приглашение `PENDING` |
| `room_videos_room_id_video_id_key` | состав комнаты |
| `room_videos_video_id_idx` | комнаты ролика и прямой `PRIVATE`-доступ |
| `room_videos_added_by_id_idx` | FK |
| `room_video_restrictions_triple_key` | проверка запрета |
| `room_video_restrictions_created_by_id_idx` | FK |
| `playlists_owner_id_idx` | личные плейлисты |
| `playlists_room_id_idx` | плейлисты комнаты |
| `playlist_videos_playlist_id_video_id_key` | состав |
| `playlist_videos_playlist_id_position_idx` | порядок |
| `playlist_videos_video_id_idx` | очистка при мягком удалении |
| `playlist_videos_added_by_id_idx` | FK |
| `video_comments_video_id_created_at_idx` | лента комментариев |
| `video_comments_visible_idx` | частичный `(video_id, created_at)` где `deleted_at IS NULL AND hidden_at IS NULL` |
| `video_comments_parent_id_idx` | ответы |
| `video_comments_author_id_idx` | FK |
| `video_comments_hidden_by_id_idx` | FK |
| `video_bookmarks_user_id_created_at_idx` | свои закладки |
| `video_bookmarks_user_id_video_id_idx` | закладки человека на ролик |
| `video_likes` PK `(user_id, video_id)` | один лайк |
| `video_likes_video_id_idx` | `COUNT(*)` по ролику |
| `video_views_video_id_created_at_idx` | сверка счётчика |
| `video_views_user_id_video_id_created_at_idx` | окно 30 минут |
| `video_moderation_actions_video_id_created_at_idx` | история ролика |
| `video_moderation_actions_actor_id_created_at_idx` | действия модератора |

`global_role` отдельно не индексируется.

## Мягкое удаление

Мягко удаляются видео и комментарии. Глобальный soft-delete middleware Prisma не включается: он спрятал бы приглашения, членство и лайки.

### Видео

Стратегия одна: строка `videos` остаётся, а пользовательские ссылки в комнатах и плейлистах удаляются в той же транзакции. Восстановления в MVP нет, поэтому хранить размещение как недоступный пункт не нужно. История модерации, ключи R2, комментарии, закладки, лайки и просмотры остаются до отдельной физической очистки.

Нормативная транзакция владельца видео:

```text
BEGIN
SELECT id FROM videos WHERE id = $id FOR UPDATE;
reject unless actor is the owner and deleted_at is null;
UPDATE videos SET deleted_at = now() WHERE id = $id;
COMMIT
```

Триггер `videos_soft_delete_cleanup` после перехода `deleted_at` из `NULL` в значение выполняет в этой же транзакции:

```text
DELETE FROM playlist_videos WHERE video_id = NEW.id;
DELETE FROM room_videos WHERE video_id = NEW.id;
```

Второе удаление каскадом снимает `room_video_restrictions` и своим триггером ещё раз чистит комнатные элементы плейлистов. Первое удаление нужно потому, что триггер размещения не трогает личные плейлисты. Очищать связи только в приложении нельзя: пропущенный `DELETE` оставил бы битую ссылку.

Повторно снять `deleted_at` триггер не даёт.

| Место | Поведение |
| --- | --- |
| Лента и поиск | Предикат требует `deleted_at IS NULL` |
| Прямой маршрут | `canView` отклоняет, ответ 404 |
| Комната | Строка размещения удалена |
| Плейлист | Строка элемента удалена |
| Закладки | Строка остаётся, список API её не возвращает |
| Лайки, комментарии, просмотры | Строки остаются и в пользовательский API не попадают |
| Новая подпись R2 | Не выдаётся |
| Уже выданная подпись | Может работать до конца своих 5 минут |
| `video_moderation_actions` | Строки остаются |
| `video_files` | Строки остаются, чтобы будущая очистка знала ключи |

Модератор этим путём видео не удаляет. Скрытие из ленты и блокировка воспроизведения меняют `moderation_status`.

### Комментарии

`deleted_at` — действие автора. `hidden_at` вместе с `hidden_by_id` — действие `MODERATOR` или `SUPER_ADMIN`. Текст обоих случаев API не отдаёт. Живые ответы сохраняют заглушку корня. Уникальность комментария от этих колонок не зависит: id не переиспользуется.

### Потеря доступа

Потеря доступа не является удалением. Закладка без права просмотра остаётся в списке без метаданных ролика и без URL. Личный элемент плейлиста остаётся и не воспроизводится. Просмотры, уже записанные, остаются. Право на файл проверяется заново.

### Будущая физическая очистка

Редакция DB-109 от 2026-12-07 принимает срок: 30 дней после `deleted_at` объекты остаются в R2, квота оригинала не освобождается, затем sweeper удаляет связанные объекты. Квота освобождается только после подтверждённого удаления оригинала. Ошибка R2 не освобождает квоту. Порядок очистки прежний: удалить объекты R2 по сохранённым ключам, затем явно удалить строки журнала модерации и `video_files`, и только после этого физически удалить `videos`. До удаления этих двух детей `RESTRICT` не даст стереть родителя. Каскад тогда снимет комментарии, закладки, лайки и просмотры, если они ещё есть. Размещения и элементы плейлистов к этому моменту уже удалены мягким удалением. Реализация sweeper — отдельный этап и этим документом не начинается. Случайный `DELETE FROM videos` из API запрещён. Подробности — в [video-upload-storage.md](video-upload-storage.md).

## Блокировка входа

`users.disabled_at` — единственная колонка блокировки. Её достаточно: состояние одно, строка пользователя и её контент остаются.

Заблокированный пользователь не проходит аутентификацию и не проходит проверку уже выданного access JWT. Обновление refresh для него тоже завершается отказом и отзывом оставшихся refresh. Видео, комнаты, комментарии и членства из-за блокировки не удаляются. Другие пользователи продолжают видеть его публичные ролики по обычным правилам `canView`.

## Триггеры

Имена ниже обязательны. У триггеров указано `EXECUTE PROCEDURE`: так пишут и на PostgreSQL 13, и на более новых версиях. `CHECK` собраны таблицей выше и здесь не повторяются.

| Имя | Когда |
| --- | --- |
| `room_members_not_owner_trg` | владелец комнаты не становится строкой участника |
| `rooms_owner_immutable_trg` | `rooms.owner_id` не меняется |
| `videos_owner_immutable_trg` | `videos.owner_id` не меняется |
| `videos_published_at_trg` | первая публикация ставит `published_at`, дальше дата неизменна |
| `videos_deleted_at_immutable_trg` | `deleted_at` нельзя снять |
| `videos_soft_delete_cleanup_trg` | мягкое удаление снимает элементы плейлистов и размещения |
| `playlists_room_immutable_trg` | `playlists.room_id` не меняется |
| `playlist_videos_same_room_trg` | комнатный элемент ссылается на размещение; блокировки `FOR SHARE` |
| `room_videos_remove_playlist_items_trg` | снятие размещения чистит комнатные элементы |
| `room_videos_place_rules_trg` | размещает только владелец ролика, и только если он владелец комнаты или `EDITOR` |
| `room_video_restrictions_owner_only_trg` | запрет создаёт только владелец комнаты |
| `room_invitations_owner_only_trg` | `invited_by_id` — владелец комнаты |
| `video_comments_parent_trg` | один уровень, тот же ролик, не ответ на удалённый или скрытый |
| `video_comments_parent_immutable_trg` | `parent_id` не меняется |
| `video_comments_video_immutable_trg` | `video_id` не меняется |
| `video_comments_removal_immutable_trg` | `deleted_at` и скрытие модератором не снимаются, текст после этого не меняется |
| `video_comments_hide_role_trg` | скрыть комментарий может только `MODERATOR` или `SUPER_ADMIN` |
| `video_views_record_rules_trg` | нет анонима, нет просмотра владельца, нет удалённого и заблокированного |

```sql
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
```

Функции `video_views_anonymous_visibility` больше нет: её заменил `video_views_record_rules`.

Триггеры не заменяют `canView`. Они держат инварианты, которые не требуют полного алгоритма прав. Доступ к данным приложения идёт через NestJS. Уровень изоляции `READ COMMITTED` достаточен, пока блокировки берутся в указанном порядке. Отдельный `SERIALIZABLE` для этих операций не требуется.

## Нормализация email

И `users.email`, и `room_invitations.email` сохраняются после `btrim` и `lower`. Сравнение — обычное равенство. Уникальный индекс по выражению `lower(email)` не создаётся. `CHECK` не даёт записать адрес в другом регистре в обход клиента.

## Вне этой схемы

В 16 таблиц сознательно не входят платежи, подписки, livestream, рекомендации, отдельная админ-панель, квоты, категории видео, процент обработки, отдельная таблица сессий, отдельная таблица изображений, журнал смены глобальных ролей и передача владения.

Отложены и схему не блокируют: разбор жалоб вне обычного API, чужие публичные ролики в комнате, CDN и публичный bucket, немедленный отзыв уже выданной подписи, анонимные просмотры и удаление аккаунта. Политика физической очистки через 30 дней принята редакцией DB-109; её реализация остаётся отдельным этапом. Таблицы сессий загрузки и заданий обработки описаны в [video-upload-storage.md](video-upload-storage.md). Их SQL применён к production 2026-12-11. Код загрузки, worker и playback ещё не написаны.

Демо storefront и правила в `storefront/.cursor/rules` этой спецификацией не переписываются. Расхождения ниже — запланированные изменения интерфейса, а не открытые вопросы базы.

## Расхождения со storefront

| Тема | Как в текущем демо | Что делает эта спецификация |
| --- | --- | --- |
| Граница доступа | Комната — граница доступа, `Video.roomId` обязателен | Видео самостоятельно. Комната — один из способов дать право. Приглашение, комнатный плейлист и размещение принадлежат комнате |
| Публичность | У комнаты есть public/private. Лента берёт видео чужих публичных комнат. Свои ролики на главную не входят | Колонки `rooms.visibility` нет. Лента состоит из `PUBLIC`-видео по предикату выше. Свой публичный ролик в неё входит. Старые публичные комнаты не переносятся |
| Роли комнаты | Только owner и viewer | Владелец — колонка комнаты. В членстве `VIEWER` и `EDITOR` с матрицей полномочий этого документа |
| Состав MVP демо | Без комментариев и админ-панели | В базе есть комментарии, лайки, просмотры, закладки, модерация и глобальные роли. Рекомендаций и отдельной админ-панели нет |
| Плейлисты | Только внутри комнаты | Добавлены личные. Комнатный по-прежнему наследует комнату и права на ролик не выдаёт |
| Аноним | Кабинет и лента завязаны на сессию | Аноним может смотреть готовые `PUBLIC` и `UNLISTED` без блока. Анонимный просмотр в `video_views` не пишется |
| Приглашение | В демо нет срока. Повторный accept идемпотентен, пока приглашение не отозвали | 7 дней, хеш, одноразовость. Приглашает владелец и выбирает `VIEWER` или `EDITOR`. Снятие участника переводит приглашения в `REVOKED` |
| Медиа | Категория, обложка, аватар, процент прогресса | Аватар, превью и обложка описаны. Категории и процента в схеме нет |
| База backend | Прикладных таблиц нет, baseline пустой | 16 таблиц MVP и две таблицы загрузки применены на Railway. Код Upload API ещё не написан |

## Порядок будущей реализации

Этот раздел описывает уже выполненный порядок схемы MVP. Он сам не разрешал миграцию загрузки. Эта миграция позже применена отдельным заданием PV-VIDEO-005.2 и в этот список не дописывается.

1. Добавить модели в `schema.prisma` в порядке зависимостей: enum, включая `REFRESH`, `THUMBNAIL` и `POSTER`; затем `User`, `AuthToken`, `Video`, `VideoFile`, `Room`, `RoomMember`, `RoomInvitation`, `RoomVideo`, `RoomVideoRestriction`, `Playlist`, `PlaylistVideo`, `VideoComment`, `VideoBookmark`, `VideoLike`, `VideoView`, `VideoModerationAction`.
2. В генератор добавить `previewFeatures = ["partialIndexes"]`. URL оставить только в `prisma7.config.ts`.
3. Составные FK ограничений и родителя комментария в Prisma-связи не переносить. Связь ответа объявлять только по `parentId` с `onDelete: Cascade`.
4. `video_files.videoId` и `video_moderation_actions.videoId` объявить с `onDelete: Restrict`. `video_views.userId` тоже `Restrict`.
5. Когда появится отдельное задание, создать новую миграцию после baseline и не редактировать `20261113170000_baseline`. В конец SQL дописать `CHECK`, три составных FK и триггеры этого документа. `prisma db push` не использовать.
6. Просмотреть SQL на неожиданные `DROP` по именам ограничений, индексов и триггеров.
7. `prisma generate` уже входит в `npm run build`. Модули NestJS и эндпоинты делаются после моделей.
8. Тесты доступа на API, когда до них дойдёт очередь: владелец может, зритель читает, посторонний получает отказ, подмена идентификаторов не открывает чужое, плейлист комнаты наследует комнату, отзыв закрывает комнату и её видео, повторное принятие не дублирует членство, удаление видео не оставляет строк в плейлистах. К ним добавляются сценарии ниже.

## Сценарии, которые спецификация уже закрывает

| # | Сценарий | Чем закрыт |
| --- | --- | --- |
| 1 | `USER` сам публикует `PUBLIC`-видео | Владелец меняет `visibility`. Триггер один раз ставит `published_at`. Предварительной модерации нет: новое видео уже `CLEAR` |
| 2 | `MODERATOR` скрывает ролик из ленты и не блокирует воспроизведение | `HIDE_FROM_FEED` переводит в `HIDDEN_FROM_FEED`. Прямая ссылка жива, пока нет `PLAYBACK_BLOCKED` и `deleted_at` |
| 3 | `SUPER_ADMIN` запрещает воспроизведение всем | `BLOCK_PLAYBACK`. `canView` отклоняет владельца, модератора и суперадмина. Новые подписи не выдаются |
| 4 | `EDITOR` загружает своё видео в комнату | Загрузка создаёт `videos.owner_id` редактора. Триггер размещения пускает `EDITOR` только с его собственным роликом |
| 5 | `EDITOR` не снимает чужое видео с комнаты | Матрица комнаты. Снять чужое размещение может владелец комнаты. Удалить чужой объект видео нельзя |
| 6 | `VIEWER` не видит запрещённый ролик в своей комнате | `roomGrant` находит строку `room_video_restrictions` и отклоняет списки, комнатный плейлист и комнатное воспроизведение |
| 7 | Запрет одной комнаты не закрывает другую комнату и прямой `PUBLIC` | Запрет читается только в `roomGrant` указанной комнаты. Прямая ветка `canView` его не смотрит |
| 8 | Публичный плейлист не открывает чужой `PRIVATE` | Элемент — не право. Каждый ролик проходит `canView`. Метаданные скрытого ролика не отдаются |
| 9 | Удалённое видео отсутствует в пользовательских выдачах | `deleted_at` отклоняет `canView`. Триггер снимает размещения и все элементы плейлистов. Лента, поиск и закладки фильтруют такие строки. Новая подпись R2 не выдаётся |
| 10 | История модерации переживает мягкое удаление | Строка видео остаётся. FK журнала — `ON DELETE RESTRICT`, мягкое удаление его не вызывает |
| 11 | Refresh нельзя использовать повторно после ротации | Повтор видит `used_at` и ставит `revoked_at` всему семейству. Частичный уникальный индекс не даёт двух живых refresh одного семейства |
| 12 | Заблокированный пользователь теряет защищённые API | `disabled_at` запрещает вход и в той же транзакции отзывает refresh. Проверка access читает пользователя и живой refresh семейства, не дожидаясь `exp` JWT |
| 13 | Одновременные операции с комнатным плейлистом не оставляют битую строку | Вставка берёт `FOR SHARE` на видео, плейлист и размещение. Снятие размещения ждёт эту блокировку и затем удаляет комнатные элементы. Обратный порядок вставку отклоняет |
