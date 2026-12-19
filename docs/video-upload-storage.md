# Video Upload и Storage

Нормативный документ PV-VIDEO-003 от 2026-12-07. Он фиксирует архитектуру, которую пользователь согласовал после PV-VIDEO-001 и PV-VIDEO-002. Журнал DB остаётся в [database-decisions.md](database-decisions.md). Правила уже существующих таблиц — в [database-design.md](database-design.md). Этот документ не заменяет их и не является разрешением менять схему, Railway или Cloudflare R2.

`StorageModule` добавлен 2026-12-11 этапом PV-VIDEO-006. 2026-12-14 этап PV-VIDEO-007 добавил `VideosModule`: создание видео, upload sessions, presigned part URL, complete, abort, reconciliation и sweeper. 2026-12-14 этап PV-VIDEO-008.1 добавил отдельный процесс Worker в инфраструктурном режиме: он не забирает `PENDING` jobs. Локальный FFmpeg 9.1 и предварительный профиль проверены на синтетических файлах; профиль не переведён в Accepted. Локальный pipeline публикует rendition, thumbnail и poster. Пользовательский playback по-прежнему не выдаётся до `READY`. Подробности в [video-worker.md](video-worker.md). Успешная загрузка оставляет видео в `PROCESSING` и одну job `PENDING`. Фактические тела ответов записаны в [videos-api.md](videos-api.md). Development bucket `pacificvido-dev-videos` прошёл проверку multipart 2026-12-10; результат записан в [pv-video-004-preflight.md](pv-video-004-preflight.md). Тот же модуль повторно проверен на этом bucket 2026-12-11 и ещё раз 2026-12-14 через HTTP API. Production bucket не вызывался. PV-VIDEO-008.5 подтвердил образ Worker на Railway: Debian, FFmpeg 5.1.9, временный диск 25 GiB. Application pipeline на Railway не запускался. Production processing выключен.

Миграция `prisma/migrations/20261210191000_video_upload_and_processing_foundation` подготовлена 2026-12-10 и проверена на отдельном локальном PostgreSQL 18.7, кодировка UTF-8, база `pacificvido_pg18_foundation_test` на `127.0.0.1:55432`. 2026-12-11 пользователь явно решил применить её к существующей production PostgreSQL без `pg_dump`, без Railway Snapshot и без проверки восстановления. Отсутствие резервной копии для этого этапа не было блокером. `npx prisma migrate deploy` выполнен один раз. `prisma migrate status` после этого сообщает, что схема актуальна и ожидающих миграций нет.

Статусы VIDEO-решений:

- **Accepted** — правило согласовано и обязательно для реализации.
- **Accepted with verification gate** — правило согласовано, но включать соответствующее поведение нельзя, пока не пройдена названная проверка. Непроверенная возможность не считается подтверждённой.
- Числовые пределы, которые зависят от ресурсов Railway, помечены как **configurable initial defaults / pending validation**.

## Журнал VIDEO-001–VIDEO-024

| ID | Решение | Связь | Статус |
| --- | --- | --- | --- |
| VIDEO-001 | Видео принадлежит пользователю, не комнате. Активный пользователь загружает ролики в личную библиотеку. | DB-004, DB-018 | Accepted |
| VIDEO-002 | `OWNER` и `EDITOR` размещают в комнате только собственные видео. Если при создании передан `roomId`, строка `room_videos` вставляется в той же транзакции PostgreSQL, что видео и upload session. Комната может показывать `UPLOADING`. | DB-007, DB-017, DB-104, DB-105 | Accepted |
| VIDEO-003 | Потеря роли `EDITOR` или исключение из комнаты не прерывает загрузку собственного видео и не снимает уже созданное размещение. Пользователь без доступа к комнате больше не видит её содержимое. | DB-007, DB-008, DB-009 | Accepted |
| VIDEO-004 | Единственный механизм загрузки MVP — browser-to-R2 multipart. Браузер передаёт части прямо в R2. NestJS ведёт сессии и выдаёт ограниченные presigned URL. Тело видеофайла API не принимает. Single PUT в MVP нет. Реальная загрузка включается только после проверки presigned `UploadPart` на development bucket. | DB-006, DB-111 | Accepted with verification gate |
| VIDEO-005 | Повторяются только неудачные части. Есть resume, abort и complete. Источник истины о частях — `ListParts`. `LocalStorage` источником истины не является. Размер части определяет сервер. | DB-006 | Accepted |
| VIDEO-006 | Статусы видео остаются `UPLOADING`, `PROCESSING`, `READY`, `FAILED`. Значение `CANCELLED` не добавляется. Отмена сессии переводит видео в `FAILED` с причиной на сессии. Soft delete остаётся `deleted_at`. | DB-004, DB-109 | Accepted |
| VIDEO-007 | `videos` и `video_files` не расширяются без доказанной необходимости. Добавляются только `video_upload_sessions` и `video_processing_jobs`. Очередь обработки — PostgreSQL, без отдельной таблицы квот. | DB-006, DB-016 | Accepted |
| VIDEO-008 | Worker — второй entrypoint этого репозитория и отдельный Railway service. Существующий API deployment не переписывается. API и worker могут выходить независимо. | DB-006 | Accepted with verification gate |
| VIDEO-009 | Два отдельных приватных bucket: `pacificvido-dev-videos` и `pacificvido-prod-videos`. Разные credentials и переменные окружения. Development не использует production bucket. Bucket выбирает backend. Frontend о выборе не знает. `PUBLIC` тоже лежит в приватном bucket. Отдельных bucket пользователей и комнат нет. Публичный bucket не создаётся. Будущие медиа следуют этой схеме. Аватары в эту задачу не входят. | DB-111, DB-114 | Accepted |
| VIDEO-010 | Оригиналы сохраняются. Выход: MP4, H.264, AAC если в исходнике есть аудио, Fast Start, не выше 1080p, без upscale. Thumbnail и poster — WebP. | DB-006, DB-114 | Accepted |
| VIDEO-011 | До `READY` пользовательские playback URL не выдаются никому. После `READY` доступ определяет `canView`. Оригинал отдельным пользовательским маршрутом не выдаётся. Playback использует rendition, thumbnail и poster. Статус комнате можно показать без URL. | DB-009, DB-019, DB-101, DB-102 | Accepted |
| VIDEO-012 | Квота учитывает оригиналы, резерв активных сессий и оригиналы soft-deleted видео, пока они хранятся. Производные файлы в квоту оригиналов не входят и учитываются как расход R2. Резерв атомарен в PostgreSQL. Рабочие числа — configurable initial defaults / pending validation. | DB-109 | Accepted with verification gate |
| VIDEO-013 | После soft delete объекты остаются в R2 30 дней, и квота оригинала не освобождается. Затем sweeper удаляет связанные объекты. Квота освобождается только после подтверждённого удаления оригинала. Удаление идемпотентно. Ошибка R2 повторяется и квоту не освобождает. Реализация sweeper — отдельный этап. | DB-109, DB-111 | Accepted |
| VIDEO-014 | У upload session свой жизненный цикл: `INITIALIZING`, `OPEN`, `COMPLETING`, `ABORTING` и терминальные `COMPLETED`, `ABORTED`, `EXPIRED`, `FAILED`. Транзакции PostgreSQL короткие. Вызовы R2 идут вне транзакции. Есть `operation_id`, lease и fence. Complete и abort не исполняются конкурентно. Неизвестный результат R2 не удаляет объект автоматически. | DB-016 | Accepted |
| VIDEO-015 | У processing job свой жизненный цикл, lease и fence. Захват через `SKIP LOCKED`. Нужны reconciliation, sweeper и восстановление после рестарта API и worker. `READY` ставится только после проверки всех обязательных производных. | DB-006 | Accepted with verification gate |
| VIDEO-016 | Заголовок `Idempotency-Key` обязателен для создания видео и для новой upload session. Повтор с тем же ключом возвращает уже созданный ресурс и не создаёт второй. | DB-014 | Accepted |
| VIDEO-017 | Контракты ниже обязательны. Прямой playback и комнатный playback — разные маршруты. Прямой маршрут не принимает `roomId`. | DB-009 | Accepted |
| VIDEO-018 | Повторная обработка `READY` в MVP не входит. Ручной retry `FAILED` разрешён только при пригодном оригинале. Повреждённый оригинал и превышение длительности — permanent errors. Замена оригинала повторной загрузкой в MVP не входит. | DB-006 | Accepted |
| VIDEO-019 | Reconciliation учитывает строки `video_files` и активные upload sessions. Объект не удаляется из-за одного неудачного или неоднозначного ответа R2. Восстановление переживает рестарт API и worker. | DB-006, DB-109 | Accepted |
| VIDEO-020 | Для MVP допустим один экземпляр API. Process-local rate limit — временное ограничение. Перед горизонтальным масштабированием API нужен общий limiter. Redis только ради rate limit не добавляется. | decisions.md | Accepted |
| VIDEO-021 | Обработка идёт в отдельном FFmpeg worker. Оригинал проверяет FFprobe. Временные файлы лежат на диске worker. Есть пределы CPU, RAM, диска и времени. FFmpeg запускается без shell interpolation. Результаты загружаются в R2. Конкретные параметры кодирования не считаются проверенными на Railway. | DB-006 | Accepted with verification gate |
| VIDEO-022 | Размер части, TTL подписи и сессии, heartbeat, lease, число попыток и пределы исходного кадра — рекомендуемые начальные значения. Они не становятся постоянными, пока не пройдена проверка Railway и development R2. | VIDEO-012, VIDEO-021 | Accepted with verification gate |
| VIDEO-023 | Обязательны категории unit, integration и e2e из раздела тестирования. Integration и e2e используют изолированные ресурсы. MinIO не доказывает совместимость с Cloudflare R2. Checklist development R2 — отдельный acceptance gate. | DB-016 | Accepted |
| VIDEO-024 | Реализация идёт по плану в конце документа. Миграция — следующее отдельное задание и требует явного разрешения. Production PostgreSQL и production R2 до отдельного согласования не затрагиваются. | DB-002 | Accepted |

## Модель

Личная библиотека — видео текущего пользователя с пустым `deleted_at`. Комната не владеет байтами. Размещение — строка `room_videos`, которую триггер `room_videos_place_rules_trg` пускает только если актёр владеет роликом и является владельцем комнаты или `EDITOR` (DB-105).

Создание с `roomId` в одной транзакции:

1. Блокировка строки пользователя, затем комнаты, в порядке уже принятом для записей комнаты.
2. Повторная проверка `disabled_at`, локальной роли и квоты.
3. Вставка `videos` (`PRIVATE`, `UPLOADING`, `CLEAR`, `listed_in_feed = false`), `video_upload_sessions` и, если передан `roomId`, `room_videos`.
4. Commit. Вызов R2 начинается после commit.

Пользователь без членства и не владелец комнаты получает на комнатные маршруты тот же 404, что и сейчас. `SUPER_ADMIN` и `MODERATOR` членство не заменяют (DB-003, DB-101). Снятие роли или членства не удаляет `room_videos` (DB-007) и не переводит свою upload session в отмену. Следующее чтение комнаты для исключённого человека уже запрещено.

`videos` и `video_files` сохраняют текущие колонки. Новые поля туда не добавляются, пока реализация не докажет, что существующей колонки недостаточно.

### video_upload_sessions

Prisma-модель `VideoUploadSession`, таблица `video_upload_sessions`. Ранний набросок называл колонки `owner_id`, `r2_upload_id`, `failure_code` и `completed_at`. В миграции PV-VIDEO-005 им соответствуют `initiated_by_id`, `upload_id`, `error_code` и `resolved_at`. Отдельной колонки `owner_id` нет: `initiated_by_id` обязан совпадать с `videos.owner_id`.

| SQL | Смысл |
| --- | --- |
| `id` | UUID сессии |
| `video_id` | Видео. `ON DELETE RESTRICT` |
| `initiated_by_id` | Кто открыл сессию. Совпадает с `videos.owner_id`. Нужен для уникальности `Idempotency-Key` |
| `idempotency_key` | UUID ключа создания. Пуст только вместе с `request_hash` |
| `request_hash` | 64 hex SHA-256 тела запроса, если ключ задан |
| `status` | `INITIALIZING`, `OPEN`, `COMPLETING`, `COMPLETED`, `ABORTING`, `ABORTED`, `EXPIRED`, `FAILED` |
| `bucket` | Bucket окружения. Клиент его не выбирает |
| `storage_key` | Серверный ключ. Клиенту не отдаётся |
| `upload_id` | Точная строка `UploadId` из `CreateMultipartUpload`. Пуста, пока создание не подтверждено. Обязательна для `OPEN`, `COMPLETING` и `COMPLETED`. В ответ API отдельно от presigned URL не кладётся |
| `declared_byte_size` | Заявленный размер оригинала, от 1 байта до 2 GiB включительно |
| `part_size_bytes` | Размер части, выбранный сервером |
| `part_count` | Число частей, от 1 до 10000, согласованное с размером |
| `mime_type` | Заявленный MIME вида `video/<token>` в нижнем регистре |
| `file_fingerprint` | 64 строчных hex, `NOT NULL`. Клиент обязан прислать метку. Сервер её не вычисляет: байты идут в R2 и через API не проходят. Пустое значение эта колонка не принимает |
| `expires_at` | Срок сессии, строго позже `created_at` |
| `fence` | Монотонный номер lease, с нуля |
| `operation_id` | Текущая внешняя операция. Задана только вместе с `lease_until` и только в `COMPLETING` или `ABORTING` |
| `lease_until` | Срок lease текущей операции |
| `error_code` | `[A-Z0-9_]{1,64}` или пусто. Непустое значение допускается только в `ABORTED`, `EXPIRED` и `FAILED` |
| `created_at`, `updated_at` | Время |
| `resolved_at` | Заполняется для `COMPLETED`, `ABORTED`, `EXPIRED` и `FAILED` и пусто в остальных статусах |

Одна активная сессия на видео: частичный уникальный индекс по `video_id` для `INITIALIZING`, `OPEN`, `COMPLETING`, `ABORTING`. Уникальность `(initiated_by_id, idempotency_key)` при ненулевом ключе. Уникальность `(bucket, storage_key)`. Уникальность `upload_id` при ненулевом значении. Ключ объекта подчиняется тем же правилам, что `video_files_storage_key_chk`, и начинается с `videos/`.

Односоставная загрузка — `part_count = 1` и `part_size_bytes` от 1 байта до 16 MiB. Multipart — `part_count > 1` и часть от 5 MiB до 16 MiB. Заявленный размер обязан попадать в сетку частей.

### video_processing_jobs

Prisma-модель `VideoProcessingJob`. Статус `CANCELLED` есть у job и не добавляется в `videos.processing_status`. Колонки `started_at` нет. Захватчик называется `locked_by`.

| SQL | Смысл |
| --- | --- |
| `id` | UUID job |
| `video_id` | Видео. `ON DELETE RESTRICT` |
| `source_file_id` | Строка `video_files` с `kind = ORIGINAL` того же видео. `ON DELETE RESTRICT` |
| `status` | `PENDING`, `RUNNING`, `SUCCEEDED`, `FAILED`, `CANCELLED` |
| `attempts`, `max_attempts` | Счётчик и предел. Предел от 1 до 10, начальное значение 3 |
| `run_after` | Не раньше этого момента |
| `lease_until`, `fence`, `locked_by` | Захват и ограждение. Lease и `locked_by` заданы только в `RUNNING` |
| `permanent` | Повтор этой ошибки запрещён. `true` только при `FAILED` |
| `last_error_code` | Код последней ошибки без текста драйвера и без секретов |
| `created_at`, `updated_at`, `finished_at` | `finished_at` обязателен для `SUCCEEDED`, `FAILED` и `CANCELLED` |

Одна активная job на видео: частичный уникальный индекс по `video_id` для `PENDING` и `RUNNING`. Исторические `FAILED` остаются. Индекс захвата — `(run_after, id)` для `PENDING`. Индекс sweeper — `lease_until` для `RUNNING` и индексы сессии по `updated_at`, `expires_at`, `lease_until`.

`CHECK` и триггеры записаны в миграции сырым SQL по DB-016. Частичные индексы описаны в `schema.prisma` через preview `partialIndexes`. Предикаты со списком статусов записаны через `OR`, потому что PostgreSQL переписывает `IN` в `ANY(ARRAY[...])`. На PostgreSQL 18.7 каталог хранит эти предикаты с приведением enum, например `status = 'PENDING'::video_processing_job_status`, и сами индексы срабатывают: вторая активная сессия и вторая активная job отклоняются, а терминальные строки того же видео сосуществуют. `prisma migrate diff` от этой базы к `schema.prisma` индексы не пересоздаёт. Существующие триггеры эта миграция не заменяет.

### `file_fingerprint`

Норматив — обязательная колонка. PV-VIDEO-005 задал поле как `String` без `nullable`, в отличие от `idempotencyKey`. CHECK требует `^[0-9a-f]{64}$`. Доменная проверка `isSha256Hex` отвергает всё остальное. Фраза API «необязательный `fileFingerprint`» этому противоречила и больше не действует.

Будущий `POST /api/videos` и новая сессия того же видео требуют `fileFingerprint`. Нет поля или значение не из 64 строчных hex — 400 `VALIDATION`. Сервер не подставляет метку сам. На чтении сессии несовпадение присланной метки с сохранённой даёт `resumable: false` и не выдаёт URL. Схема из-за этого не меняется.

### MIME сессии

Норматив `video_upload_sessions.mime_type` — уже записанный CHECK `^video/[a-z0-9][a-z0-9.+-]{0,126}$`. Это строчная форма семейства `video/<token>` из PV-VIDEO-003. Существующий `video_files_kind_media_chk` для `ORIGINAL` и `RENDITION` остаётся `mime_type LIKE 'video/%'` и этой миграцией не меняется.

Список `video/mp4`, `video/quicktime`, `video/webm` в утверждённых `video-upload-storage.md`, `database-design.md` и в сохранённом тексте PV-VIDEO-002 не найден. Все три значения текущий CHECK принимает; на PostgreSQL 18.7 вставлены `video/webm` и `video/quicktime`. Будущий API, когда его будут писать, принимает от клиента только эти три типа. Сужать CHECK отдельным изменением этой миграции не нужно: SQL совпадает с уже принятым семейством, а не с незафиксированным списком. Более узкий CHECK — только отдельное задание.

Квота по-прежнему не отдельная таблица. Её считает приложение под блокировкой строки пользователя. Чистые правила начальных пределов лежат в `src/modules/videos/domain` и покрыты unit-тестами. API, sweeper и worker этой миграцией не создаются.

### Каталог миграции `20261210191000_video_upload_and_processing_foundation`

Дата файла: 2026-12-10. Целевая база production — Railway PostgreSQL, база `railway`, публичный прокси `shinkansen.proxy.rlwy.net:38314`. Фактическая версия на момент применения: PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5), `server_encoding = UTF8`. Миграция применена 2026-12-11, запись в `_prisma_migrations` завершена в `2026-12-11T04:26:41.594Z`. Контрольная сумма файла и записи: `8d8923ea2ea81b36c078f35a52ebc3cc5499be417c97eb1d18a30f313de06042`. SQL перед применением не менялся.

Индексы сессий:

- `video_upload_sessions_pkey`
- `video_upload_sessions_one_active_video_key` — уникальный, активные статусы
- `video_upload_sessions_idempotency_key` — уникальный, `idempotency_key IS NOT NULL`
- `video_upload_sessions_bucket_storage_key_key`
- `video_upload_sessions_upload_id_key` — уникальный, `upload_id IS NOT NULL`
- `video_upload_sessions_initializing_updated_at_idx`
- `video_upload_sessions_open_expires_at_idx`
- `video_upload_sessions_operation_lease_idx`
- `video_upload_sessions_active_initiated_by_idx`
- `video_upload_sessions_video_id_created_at_idx`

Индексы jobs:

- `video_processing_jobs_pkey`
- `video_processing_jobs_one_active_video_key` — уникальный, `PENDING` и `RUNNING`
- `video_processing_jobs_pending_run_after_idx` — `(run_after, id)`
- `video_processing_jobs_running_lease_until_idx`
- `video_processing_jobs_video_id_created_at_idx`

`CHECK` сессий: `declared_byte_size`, `part_count`, `part_shape`, `expires`, `fence`, `bucket`, `storage_key`, `mime`, `fingerprint`, `request_hash`, `idempotency_pair`, `upload_id`, `operation_lease`, `resolved_at`, `error_code`.

`CHECK` jobs: `attempts`, `fence`, `permanent`, `lease`, `finished_at`, `error_code`.

FK, все `ON DELETE RESTRICT` и `ON UPDATE RESTRICT`:

- `video_upload_sessions_video_id_fkey`
- `video_upload_sessions_initiated_by_id_fkey`
- `video_processing_jobs_video_id_fkey`
- `video_processing_jobs_source_file_id_fkey`

Новые триггеры: `video_upload_sessions_owner_trg`, `video_processing_jobs_original_trg`, `videos_processing_files_trg`. Они не заменяют прежние 18 триггеров. `videos_processing_files_trg` срабатывает на вставку и на смену `processing_status`, видит строки `video_files` той же транзакции и запрещает `READY` → `PROCESSING`.

Проверка 2026-12-10 на переносном PostgreSQL 19.0 с кодировкой WIN1251 не заменяет проверку версии production. Перед production-применением тот же SQL ещё раз прогнан на локальном PostgreSQL 18.7, `server_encoding = UTF8`, база `pacificvido_pg18_foundation_test`. `npm run test:integration:db`: 27 тестов прошли. Сценарий `cascades room rows and leaves videos, files, and other rooms` больше не пишет просмотр от владельца. Просмотр создаёт зритель комнаты, в которой размещён ролик. Вставка от владельца по-прежнему отклоняется с `owner views are not counted`. Триггер `video_views_record_rules` и правило подсчёта не менялись.

После `migrate deploy` каталог production сверен чтением, без тестовых `INSERT`, `UPDATE` и `DELETE`. Прикладных таблиц 18, enum 12, `CHECK` 57, внешних ключей 37, триггеров 21, функций 20, индексов прикладных таблиц 77. `video_upload_sessions` и `video_processing_jobs` пусты. Прежние 18 триггеров на месте, их определения совпали с базой до этой миграции. Три составных FK сохранены. Счётчики строк прежних таблиц не изменились: 2 пользователя, 2 комнаты, 1 участник, 1 приглашение, 29 строк `auth_tokens`, остальные прежние таблицы пусты. Это сравнение счётчиков, не восстановление из копии. Каталог production совпал с локальной базой, где применены те же три миграции. `prisma migrate diff` по-прежнему предлагает снять три составных FK. Этот diff не применялся.

`file_fingerprint` в будущем Upload API обязателен. Допустимые MIME этого API: `video/mp4`, `video/quicktime`, `video/webm`. `CHECK` PostgreSQL для MIME не сужался. Это не проверка полного upload pipeline. StorageModule, Upload API, worker, FFmpeg, playback и frontend этой миграцией не созданы.

## Жизненные циклы

`visibility`, модерация и `deleted_at` в автоматы обработки не входят. Soft delete — отдельная команда владельца из любого статуса обработки.

```mermaid
stateDiagram-v2
  [*] --> UPLOADING
  UPLOADING --> PROCESSING: originalCommittedAndJobInserted
  UPLOADING --> FAILED: abortExpireOrRejectedUpload
  PROCESSING --> READY: derivativesVerified
  PROCESSING --> FAILED: attemptsExhaustedOrPermanent
  FAILED --> PROCESSING: manualRetryWithUsableOriginal
```

`READY` в `PROCESSING` в MVP не переходит. `FAILED` возвращается в `PROCESSING` только ручным retry при пригодном `ORIGINAL`. Новый оригинал при этом не загружается.

Сессия:

```mermaid
stateDiagram-v2
  [*] --> INITIALIZING
  INITIALIZING --> OPEN: multipartIdStored
  INITIALIZING --> FAILED: createRejected
  OPEN --> COMPLETING: completeRequested
  OPEN --> ABORTING: abortRequested
  OPEN --> EXPIRED: sweeperAfterDeadline
  COMPLETING --> COMPLETED: headObjectAndDbCommit
  COMPLETING --> FAILED: definiteRejection
  COMPLETING --> OPEN: partsRejectedBeforeComplete
  ABORTING --> ABORTED: abortConfirmed
  ABORTING --> FAILED: abortNeedsReconciliation
```

Переход `COMPLETING` → `OPEN` добавлен 2026-12-14 в PV-VIDEO-007. Он разрешён только когда `CompleteMultipartUpload` ещё не вызывался, а `ListParts` показал неполный или несовпавший набор. После любого вызова complete сессия в `OPEN` не возвращается.

`COMPLETED`, `ABORTED`, `EXPIRED` и `FAILED` терминальны. Повтор complete уже завершённой сессии возвращает тот же результат. Complete после abort и abort после complete — конфликт. В `COMPLETING` новый abort не стартует, пока reconciliation не определит результат. Истёкшая `OPEN` сессия URL не получает. Sweeper переводит её в `EXPIRED` и вызывает `AbortMultipartUpload`, если `r2_upload_id` известен.

`INITIALIZING` без `r2_upload_id` после потери процесса не удаляет неизвестный объект. Текст PV-VIDEO-003 переводил такую сессию в `FAILED` сразу. PV-VIDEO-007, 2026-12-14, заменил этот шаг: sweeper ищет multipart по точному `storageKey` через `ListMultipartUploads`. Единственный кандидат открывает сессию и сохраняет upload id из списка без побайтового сравнения с ответом `CreateMultipartUpload`. Несколько кандидатов не выбираются. Ноль кандидатов запоминается; второй такой осмотр после grace 2 минуты переводит сессию в `FAILED` с `UPLOAD_CREATE_REJECTED`. До этого сессия остаётся `INITIALIZING`. Lifecycle development bucket по-прежнему не менялся.

Job: `PENDING` → `RUNNING` → `SUCCEEDED`, либо `RUNNING` → `PENDING`, если lease истёк и попытки остались, либо `RUNNING` → `FAILED`. Heartbeat продлевает `lease_until` только при своём `fence` и не увеличивает `attempts`. Устаревший fence не публикует `READY`.

Порядок блокировок записи, обязательный и для API, и для Worker: глобальный advisory lock администратора не берётся; строка пользователя-владельца; строка комнаты, только если транзакция пишет комнату или `room_videos`; строка видео; строка upload session, затем processing job, если нужны обе. Нельзя блокировать видео до пользователя, комнату до пользователя или job до видео. `SKIP LOCKED` может захватить только строку job и в этой транзакции не берёт пользователя, комнату или видео. Вызов R2 или FFmpeg внутри транзакции запрещён. PV-VIDEO-008.2 исполняет этот порядок для очереди: claim блокирует только job, а retry, failure, cancellation и recovery открывают новую транзакцию и берут пользователя, затем видео, затем job. Комнату очередь не блокирует, потому что room и `room_videos` не пишет. PV-VIDEO-008.3 ставит `SUCCEEDED` и `READY` той же короткой транзакцией после трёх подтверждённых объектов и не вызывает R2 внутри неё.

Complete и abort:

1. Короткая транзакция ставит `COMPLETING` или `ABORTING`, новый `operation_id`, увеличивает `fence` и пишет `lease_until`.
2. Вне транзакции выполняются `ListParts`, `CompleteMultipartUpload` или `AbortMultipartUpload`, затем `HeadObject`, где он нужен.
3. Короткая финальная транзакция применяется только при том же `fence` и `operation_id`. Она берёт блокировки в порядке пользователь, видео, сессия. Если за время R2 видео получило `deleted_at`, владелец получил `disabled_at` или модерация стала `PLAYBACK_BLOCKED`, подтверждённый объект всё равно регистрируется как `ORIGINAL`, а сессия становится `COMPLETED`. Job и переход в `PROCESSING` в этих случаях не создаются. Удалённое видео остаётся `UPLOADING`. Это уточнение PV-VIDEO-007 от 2026-12-14: прежний текст не записывал финальную транзакцию при soft delete или блокировке и оставлял бы подтверждённый объект без строки `video_files`.
4. Если ответ R2 потерян, сессия остаётся в промежуточном статусе. Объект из-за неизвестного результата не удаляется. Следующий проход сверяет `ListParts`, `HeadObject` и строку `video_files`. На development R2 2026-12-10 успешный complete с недоставленным телом ответа выглядел так: `HeadObject` с ожидаемым размером, upload отсутствует в списке, повторный complete возвращает `NoSuchUpload`. Пока размер не подтверждён, сессия успешной не считается. `AbortMultipartUpload` после такого complete вернул 204 и объект не удалил, поэтому статус abort удаление не доказывает.
5. PV-VIDEO-007.1, 2026-12-14: `CreateMultipartUpload` пишет metadata `pv-session` с id сессии. Совпадение размера само по себе объект не подтверждает, и клиентский `fileFingerprint` тоже. `ORIGINAL` регистрируется, только если metadata совпала с сессией или ETag совпал с ответом только что выполненного conditional complete. Иначе сессия остаётся `COMPLETING` или `ABORTING`, объект не удаляется и резерв квоты не снимается. Подтверждённый при abort объект по-прежнему даёт `FAILED` / `ABORT_OBJECT_REMAINS`, `ORIGINAL`, видео `FAILED` и без job.

`READY` записывается одной транзакцией вместе с метаданными rendition, thumbnail и poster и только если `HeadObject` подтвердил все три обязательных объекта, fence актуален, job ещё `RUNNING`, видео не удалено. Частичный набор производных `READY` не ставит. PV-VIDEO-008.3 делает это в `ProcessingPublicationService`: три `VideoFile`, затем job `SUCCEEDED`, затем видео `READY`. Metadata производных — `pv-job`, `pv-attempt`, `pv-fence`. Совпадение размера без неё объект не публикует. Неизвестный результат commit объекты не удаляет. Оригинал и его квота не снимаются. Отложенный orphan sweeper производных добавлен в PV-VIDEO-008.4 и по умолчанию ничего не удаляет. Подробности в [video-worker.md](video-worker.md).

## Квоты и удаление

Configurable initial defaults / pending validation, пока Railway и worker не измерены:

| Параметр | Начальное значение |
| --- | --- |
| Максимальный размер оригинала | 2 GiB |
| Квота пользователя на оригиналы | 20 GiB |
| Одновременно активных загрузок | 2 |
| Максимальная длительность | 60 минут |

Значения читаются из конфигурации окружения. Включение этих пределов в production зависит от оценки CPU, RAM, диска и времени worker.

В квоту входят размер `ORIGINAL`, `declared_byte_size` активных сессий и оригиналы видео с `deleted_at`, пока физическое удаление оригинала не подтверждено. `RENDITION`, `THUMBNAIL` и `POSTER` в эту квоту не входят. Они остаются частью фактического объёма R2 и инфраструктурных расходов.

Резерв считается в транзакции под блокировкой строки пользователя: сумма учитываемых оригиналов и активных резервов плюс новая заявка не превышает квоту, и число активных сессий меньше предела. Отдельная таблица квот не создаётся. Резерв снимается, когда сессия становится `ABORTED`, `EXPIRED` или `FAILED` до записи `ORIGINAL`. После успешного complete резерв заменяется фактическим размером оригинала из `HeadObject`. Объект больше заявленного размера не принимается.

После soft delete файлы 30 дней остаются в R2, и квота оригинала не освобождается. Затем отдельный этап реализует sweeper: удалить все связанные объекты, и только после подтверждённого отсутствия оригинала снять его с квоты и удалить строки, которые держат `ON DELETE RESTRICT`. Повторная очистка безопасна. Ответ «объект уже отсутствует» для конкретного ключа считается подтверждением. Любая другая ошибка R2 или неизвестный результат оставляет строку и квоту на месте и ставит повтор. Один неудачный запрос к R2 квоту не освобождает.

## API

Соглашения текущих маршрутов сохраняются: префикс `/api`, Bearer access token, `JwtAuthGuard`, `Cache-Control: no-store`, тело ошибки `{ statusCode, message, code }`. `ownerId` из клиента не принимается. Ключи хранилища, секреты и сырой `r2_upload_id` в ответах нет. Размеры в JSON — десятичные строки, не сырой `BigInt`. Сообщения на английском. Чужая или невидимая комната — 404 с тем же текстом, что у комнат. Чужое видео на прямом маршруте, которое нельзя показать, — 404 без названия.

Стабильные `code`: `VALIDATION`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `QUOTA_EXCEEDED`, `UPLOAD_LIMIT`, `SESSION_CLOSED`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_CONFLICT`, `NOT_READY`, `RETRY_NOT_ALLOWED`, `RATE_LIMITED`.

### `GET /api/videos`

Личная библиотека текущего пользователя. Query: `page`, `limit` (по умолчанию 1 и 20, максимум 100), необязательный `processingStatus`. Сортировка `createdAt DESC`, `id DESC`. Удалённые ролики не входят. Ответ: `items[]` из `videoId`, `title`, `description`, `visibility`, `processingStatus`, `failureCode`, `createdAt`, `byteSize` оригинала или `null`, и `pageInfo`. URL файлов нет.

### `POST /api/videos`

Создаёт видео и первую upload session. Заголовок `Idempotency-Key` обязателен. Тело: `title`, необязательный `description`, `declaredByteSize`, `mimeType`, обязательный `fileFingerprint` и необязательный `roomId`. `partSize` клиент не присылает. `fileFingerprint` — 64 строчных hex. Без него или с другим значением ответ 400 `VALIDATION`. `mimeType` в API — только `video/mp4`, `video/quicktime` или `video/webm`. CHECK базы шире и описан в разделе MIME сессии.

Право: аутентифицированный пользователь без `disabled_at`. С `roomId` актёр должен быть `OWNER` или `EDITOR` этой комнаты. `VIEWER` — 403. Чужая комната — 404.

Успех — 201: `videoId`, `sessionId`, `status`, `processingStatus`, `partSize`, `partCount`, `expiresAt`, `failureCode` и `parts[]` с `partNumber`, `url` и `contentLength`. Поля `status`, `processingStatus`, `partCount`, `failureCode` и `contentLength` добавлены реализацией PV-VIDEO-007 и не заменяют прежний набор. Повтор того же ключа тем же пользователем возвращает 200 и тот же ресурс, не второй ролик. Тот же ключ с другим телом — 409 `IDEMPOTENCY_CONFLICT`. Нет ключа — 400 `IDEMPOTENCY_KEY_REQUIRED`. Квота и число активных сессий — 409 `QUOTA_EXCEEDED` или `UPLOAD_LIMIT`.

После commit API вызывает `CreateMultipartUpload`. Отказ R2 переводит сессию и видео в `FAILED` и не оставляет клиенту URL. Потеря ответа после успеха чинится повтором с тем же ключом.

### `POST /api/videos/:videoId/uploads`

Новая сессия того же видео. `Idempotency-Key` обязателен. Тело повторяет `declaredByteSize`, `mimeType` и обязательный `fileFingerprint`. Разрешено владельцу, только если нет активного сеанса и нет строки `ORIGINAL`: видео ещё `UPLOADING` после оборванной сессии или `FAILED` без записанного оригинала. Замена уже записанного оригинала — 409 `RETRY_NOT_ALLOWED` (VIDEO-018).

### `GET /api/videos/:videoId/uploads/:sessionId`

Состояние для владельца: `sessionId`, `videoId`, `status`, `processingStatus`, `declaredByteSize`, `partSize`, `partCount`, `expiresAt`, `resumable`, `confirmedParts[]` с `partNumber`, `etag` и `size`, `confirmedByteSize`, `progress` и `failureCode`. Части читаются из `ListParts`. Пагинация `ListParts` скрыта сервером. Несовпадение `fileFingerprint` даёт `resumable: false` и не выдаёт URL. Очистка `LocalStorage` этот маршрут не ломает: клиент заново передаёт идентификаторы и метку файла.

### `POST /api/videos/:videoId/uploads/:sessionId/parts`

Тело: `partNumbers[]`. Сервер проверяет владельца, статус `OPEN`, срок и что номера выводятся из `declaredByteSize` и серверного `partSize`. Ответ — новые presigned URL. Закрытая или просроченная сессия — 409 `SESSION_CLOSED`. Повторное получение URL для ещё открытой сессии разрешено. Повторно загружается только неудачная часть.

### `POST /api/videos/:videoId/uploads/:sessionId/complete`

Тело: `parts[]` с `partNumber` и `etag`. Список клиента сверяется с `ListParts`, а не принимается как доказательство. Успех — 200 и видео в `PROCESSING`. Повтор после успеха возвращает то же состояние. Конкурентный abort — один победитель, второй получает 409. Потеря HTTP-ответа после успешного complete чинится повтором: финальная транзакция идемпотентна.

### `POST /api/videos/:videoId/uploads/:sessionId/abort`

Тело пустое. Владелец. Идемпотентен. Видео становится `FAILED`, `failureCode` сессии отличает отмену от порчи файла. Размещение в комнате не снимается. Soft delete не ставится.

### `POST /api/videos/:videoId/retry-processing`

Только владелец, только `FAILED`, только при пригодном `ORIGINAL`, без `deleted_at` и без `PLAYBACK_BLOCKED`. Permanent error — 409 `RETRY_NOT_ALLOWED`. Успех создаёт новую job и ставит `PROCESSING`. Повтор, пока job активна, возвращает текущее состояние и вторую job не создаёт.

### `GET /api/videos/:videoId`

Метаданные для того, кому `canView` разрешает видеть ролик. До `READY` URL нет. Владелец видит статус и `failureCode`. Участник комнаты видит статус размещённого ролика через комнатный список, не через этот прямой маршрут, если прямое право отсутствует.

### `GET /api/rooms/:roomId/videos`

Список размещений для `OWNER`, `EDITOR` и `VIEWER`. Чужой, включая `SUPER_ADMIN` без членства, — 404. Элемент содержит метаданные и `processingStatus` без URL файла. `room_video_restrictions` скрывает ролик у указанного участника. Запрет не действует на владельца комнаты (DB-008).

### `POST /api/videos/:videoId/playback`

Прямой playback. Тело без `roomId`. Поле `roomId` — 400. Право: `canView` в прямом контексте, `processingStatus = READY`, ролик не удалён и не `PLAYBACK_BLOCKED`. До `READY` — 409 `NOT_READY`, в том числе владельцу. Ответ: `renditionUrl`, `thumbnailUrl`, `posterUrl`, `expiresAt` на 5 минут (DB-111). Строка URL в базу не пишется. Оригинала в ответе нет.

### `POST /api/rooms/:roomId/videos/:videoId/playback`

Комнатный playback. Контекст — только эта комната. Публичность ролика право комнаты не заменяет. До `READY` — 409 `NOT_READY`, статус при этом уже виден в списке комнаты. Тот же состав URL, что у прямого playback. Разделение маршрутов — поправка к проекту PV-VIDEO-002, где один playback принимал необязательный `roomId`: такой параметр на прямом маршруте обходил бы DB-009.

### `DELETE /api/videos/:videoId`

Мягкое удаление владельцем. 204. Повтор — 404. Чужой — 404. Триггер снимает размещения и элементы плейлистов. Новые URL не выдаются. Объекты остаются 30 дней (VIDEO-013).

Анонимная загрузка — 401. Анонимный playback готовых `PUBLIC` и `UNLISTED` следует DB-009 и появляется вместе с этим API. Комнатный playback анониму недоступен.

Process-local limiter для этих маршрутов повторяет уже принятый образец: память процесса, сброс при рестарте, не общий для нескольких экземпляров, без `X-Forwarded-For`. Конкретные пороги выбираются при реализации и остаются временными (VIDEO-020). `trust proxy` этим документом не включается.

## Хранение

Ключи генерирует сервер:

- `videos/{videoId}/original/{sessionId}`
- `videos/{videoId}/renditions/{jobId}/attempt-{n}.mp4`
- `videos/{videoId}/thumbnails/{jobId}/attempt-{n}.webp`
- `videos/{videoId}/posters/{jobId}/attempt-{n}.webp`

В `video_files` попадает ключ успешной попытки. Номер попытки не даёт устаревшему worker перезаписать удачный объект. Presigned URL в PostgreSQL не хранятся.

Переменные окружения, без значений в репозитории: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_ENDPOINT`. У development и production разные значения. Старт production отвергает bucket `pacificvido-dev-videos` и наоборот. Development и test отвергают `pacificvido-prod-videos`. Имена секретов в логи и ответы не попадают, значения тоже.

Набор необязателен целиком. Все пять пустые — API стартует, а вызов storage-операции возвращает `STORAGE_NOT_CONFIGURED` без сети. Заполнена только часть — старт отклоняется, текст ошибки называет переменные и не содержит их значений. Заполнены все пять — `StorageModule` создаёт один `S3Client` на процесс. Endpoint должен быть ровно `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. Region клиента — `auto`.

Тесты очистки и checklist multipart используют только `pacificvido-dev-videos`. Production bucket в тестах запрещён.

В production заполненные R2 credentials сами не открывают загрузку. `VIDEO_UPLOADS` по умолчанию `off`. `canary` пускает только серверный UUID из `VIDEO_UPLOAD_CANARY_USER_ID`. `enabled` дополнительно требует `VIDEO_UPLOADS_CONFIRM=pacificvido-video-uploads` и в первом прогоне не включается. Создание, выдача частей, complete и чтение сессии закрыты для остальных. Abort собственной сессии остаётся. Production sweeper не стартует от одного факта настройки R2: нужны `UPLOAD_SWEEPER=on` и `UPLOAD_SWEEPER_CONFIRM=pacificvido-upload-sweeper`, и в canary он видит только сессии этого пользователя. Порядок включения — в [production-video-rollout.md](production-video-rollout.md).

## StorageModule

Каталог `src/modules/storage`. Модуль не зависит от Prisma, пользователей, комнат, auth, видео и HTTP. Контроллера нет. Credentials наружу не экспортируются.

Ключи строит `storage-key.factory.ts` по формулам выше. На вход принимаются UUID и положительный номер попытки до 10000. Готовый ключ начинается с `videos/`, не длиннее 1024 символов, без ведущего `/`, без `..`, `://`, обратной косой черты и управляющих символов. Имя bucket в ключ не входит.

Клиент AWS SDK v3.1189.0. `requestChecksumCalculation` и `responseChecksumValidation` равны `WHEN_REQUIRED`: начиная с SDK 3.729 стандартный CRC32 R2 не принимает. `maxAttempts` равен 1, поэтому SDK сам не повторяет `CreateMultipartUpload` и `CompleteMultipartUpload`. Повторы чтений делает модуль: до 3 попыток только для `STORAGE_UNAVAILABLE`. Изменяющие операции после таймаута или обрыва не повторяются и получают `STORAGE_OPERATION_UNCERTAIN`.

Таймауты не общие. Metadata, create, abort и delete — 10 секунд. `CompleteMultipartUpload` — 60 секунд. `PutObject` и ожидание заголовков `GetObject` — до 60 минут. Тело `GetObject` этим таймером не обрывается; его останавливает `AbortSignal` вызывающего. Модуль не открывает транзакцию PostgreSQL.

TTL подписи части по умолчанию 900 секунд, потолок тот же. TTL `GetObject` по умолчанию 300 секунд, потолок тот же. 900 остаётся начальным значением VIDEO-022 и этим этапом не становится Accepted. 300 совпадает с уже принятым окном DB-111 и тоже не объявляется новым постоянным пределом.

| Метод | Повторы | Контракт |
| --- | --- | --- |
| `createMultipartUpload` | нет | `uploadId` возвращается точной строкой. Пустой id — неопределённый результат, второй create не выполняется. Metadata `pv-session` — UUID сессии, выданный сервером. Клиентский fingerprint в metadata не пишется |
| `presignUploadPart` | нет | Подписываются `content-length`, `partNumber` и `uploadId`. Часть 1–10000. URL в лог не пишется |
| `listParts` | чтение | Все страницы. В результате `partNumber`, `size`, `etag`. Кавычки ETag не снимаются. Одна страница при `IsTruncated` не считается полным списком |
| `completeMultipartUpload` | нет | Части сортируются, повтор номера отклоняется. Успех требует ETag, не только HTTP 200. `If-None-Match: *` уходит только при явном `ifNoneMatch: true` |
| `abortMultipartUpload` | нет | `ABORTED` или `UPLOAD_NOT_FOUND`. Ни один исход не доказывает, что собранного объекта нет |
| `listMultipartUploads` | чтение | Страницы по префиксу `videos/`. Префикс не равен точному ключу. `uploadId` не нормализуется и не сравнивается с id создания |
| `headObject` | чтение | 404 — объекта нет. 403 и 5xx этим отсутствием не становятся. Читает `pv-session`. Значение не-UUID считается отсутствующим |
| `getObject` | чтение до заголовков | Поток Node.js. Файл целиком в `Buffer` не читается |
| `putObject` | нет | `Buffer` или `Readable` и известный `Content-Length`. Для оригиналов пользователя не предназначен |
| `deleteObject` | нет | Точный ключ в bucket из окружения. Чужой bucket передать нельзя |
| `presignGetObject` | нет | Подпись для будущего playback. `canView` модуль не проверяет |

Коды ошибок не привязаны к HTTP NestJS: `STORAGE_NOT_CONFIGURED`, `STORAGE_ACCESS_DENIED`, `STORAGE_OBJECT_NOT_FOUND`, `STORAGE_UPLOAD_NOT_FOUND`, `STORAGE_INVALID_REQUEST`, `STORAGE_UNAVAILABLE`, `STORAGE_OPERATION_UNCERTAIN`, `STORAGE_CANCELLED`, `STORAGE_PRECONDITION_FAILED`, `STORAGE_PAGINATION_INCOMPLETE`. Клиенту не отдаются сырой текст SDK, XML, credentials, presigned URL и endpoint.

Проверка 2026-12-11 шла через `StorageModule` и development bucket. Неверный `Content-Length` получил HTTP 403 и не появился в `ListParts`. Части 16 MiB и 1 MiB собрались в объект 17 825 792 байта. ETag ответа PUT совпал со списком. Поток `GetObject` и presigned GET дали тот же SHA-256. `PutObject` из локального файла 2 MiB прошёл потоком. `UploadId` создания и списка различались побайтно; код их не сравнивает. Повторный abort того же id снова вернул 204, неизвестный id — `NoSuchUpload`. `If-None-Match: *` на ключе, где объект уже был, вернул `STORAGE_PRECONDITION_FAILED` и объект не заменил. Заголовок в обычный complete не включён: восстановление PV-VIDEO-004 рассчитано на безусловный complete. Браузерный PUT одной части 64 KiB с `http://localhost:3001` получил HTTP 200 и читаемый ETag; 16 MiB в этом прогоне отправлял HTTP-клиент, не браузер. Свой префикс `videos/_pv006/` после прогона пуст. CORS, lifecycle и права bucket не менялись.

Обычный `npm test` эти сетевые тесты не запускает. Команда:

`R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos npm run test:integration:r2`

Браузерный тест дополнительно требует `R2_BROWSER_PUT=1` и открытие `http://localhost:3001`, пока тест ждёт. Без открытой страницы он не считается пройденным.

## Профиль FFmpeg

### Утверждённые требования

- Контейнер MP4, видео H.264, аудио AAC только если FFprobe нашёл аудиодорожку.
- Fast Start: метаданные в начале файла.
- Выход не выше 1920×1080. Меньший кадр не увеличивается.
- Thumbnail и poster — WebP.
- Сначала FFprobe, затем FFmpeg.
- Аргументы передаются массивом, без оболочки и без подстановки пользовательской строки в команду.
- Входные протоколы и сеть FFmpeg ограничены чтением локального временного файла.
- Временный каталог принадлежит job и удаляется в `finally`.
- Превышены длительность, повреждён контейнер или исчерпан ресурс — job не зацикливается.
- `READY` только после успешной проверки всех обязательных производных в R2.

### Рекомендуемые параметры

Это начальное предложение, не результат прогона на Railway:

| Параметр | Рекомендация |
| --- | --- |
| CRF | 23 |
| Preset | `veryfast` |
| Стратегия битрейта | CRF с потолком `-maxrate 8M -bufsize 16M`, не постоянный битрейт |
| Аудио | AAC 128 кбит/с, если дорожка есть. Если аудио нет, выход без аудиодорожки и без синтетической тишины |
| FPS | Не выше 30 и не выше исходного. Кадры вверх не достраиваются |
| Пиксели | `yuv420p` |
| Исходное разрешение | Длинная сторона больше 3840 пикселей — permanent error, без попытки декодировать более крупный кадр на маленьком worker |
| Fast Start | `+faststart` |
| Параллельность | Одна тяжёлая job на процесс worker, пока замер не разрешит больше |

Ожидаемое влияние, как оценка, не как измерение: `veryfast` и CRF 23 снижают время относительно `medium`, но часовой 1080p-ролик на малом vCPU может занять порядка времени воспроизведения или больше. Исходник 2 GiB требует временный диск на оригинал, выход и промежуточные файлы, то есть несколько гигабайт. Нехватка диска или RAM должна завершать job контролируемой ошибкой, а не процессом без очистки.

### Pending validation

Размер части 16 MiB и подпись `Content-Length` проверены на development R2 2026-12-10. 2026-12-14 локальный прогон синтетических файлов на FFmpeg 9.1 показал, что профиль CRF 23 / `veryfast` / 8 Mbps кодируется, но не переводит его в Accepted и не заменяет замер Railway. CRF, preset, maxrate, предел FPS, отказ на 3840 пикселях, одна job на процесс, TTL части, TTL сессии, heartbeat, lease и число попыток остаются configurable initial defaults / pending validation.

Рекомендуемые стартовые операционные значения до замера: часть 16 MiB, подпись части 15 минут, сессия 24 часа, heartbeat чаще lease, lease несколько минут, не больше 3 попыток на восстановимую ошибку. Permanent error попытки не тратит до бесконечности.

## Проверки перед реализацией

Реальная загрузка и реальный transcode включаются только после своего gate. Gate development R2 для presigned `UploadPart` пройден 2026-12-10 и записан в [pv-video-004-preflight.md](pv-video-004-preflight.md). Локальный FFmpeg проверен 2026-12-14 и записан в [video-worker.md](video-worker.md). Gate Railway для Worker не пройден.

### Development R2

Проверка 2026-12-10 выполнялась только на `pacificvido-dev-videos`. Production bucket не вызывался. Checklist, который эта проверка закрывала:

- `CreateMultipartUpload`;
- presigned `UploadPart`;
- загрузку из браузера;
- `Content-Length`;
- видимость ETag через CORS;
- `ListParts`;
- `CompleteMultipartUpload`;
- `AbortMultipartUpload`;
- `HeadObject`;
- истечение URL;
- повторное использование URL;
- поведение при потере ответа.

Совместимость MinIO эти пункты не закрывает.

### Railway и FFmpeg

Проверить на будущем worker service, не утверждая, что проверка уже была:

- доступные CPU и RAM;
- временный диск или volume, достаточный для согласованного максимума;
- наличие FFmpeg и FFprobe;
- короткий тестовый файл;
- файл у согласованного максимума размера и длительности;
- поведение при нехватке ресурсов;
- graceful shutdown;
- восстановление job после рестарта worker.

Пока этого нет, числовые пределы VIDEO-012 и параметры VIDEO-022 в production не фиксируются как окончательные.

## Тестирование

Unit: переходы статусов видео, сессии и job; права владельца, `OWNER`, `EDITOR`, `VIEWER`, постороннего, `SUPER_ADMIN` без членства и `disabled`; квота и резерв; retry и permanent error; идемпотентность; генерация ключей; validation DTO и размера части.

Integration, против отдельной тестовой PostgreSQL и изолированного хранилища, не production: транзакции создания и complete; `SKIP LOCKED`; lease и fence; multipart; reconciliation после потерянного ответа; очистка, которая не удаляет объект с неизвестным результатом и не удаляет ключ из `video_files`; FFprobe и FFmpeg на коротком синтетическом файле. Подмена Prisma не заменяет этот прогон. Локальный opt-in прогон FFmpeg описан в [video-worker.md](video-worker.md). Он не входит в `npm test` и не заменяет pipeline с R2.

E2E: успешная загрузка, resume, abort, complete, retry, ошибка R2, ошибка PostgreSQL, рестарт worker, soft delete, физическое удаление после 30 дней на изолированном хранилище, отзыв роли, приватность комнаты, запрет `SUPER_ADMIN` без членства, отсутствие playback URL до `READY`.

Checklist development R2 выполняется отдельно и не подменяется e2e на MinIO.

## План реализации

Порядок следующий. Шаг нельзя начинать раньше его gate, если gate для него указан.

1. Проверка development R2 по checklist выше. Production bucket не трогать.
2. Проверка Railway и FFmpeg по checklist выше. Локальный FFmpeg проверен 2026-12-14. Пункты Railway не выполнены.
3. Подготовка Prisma migration для двух новых таблиц. Файл `20261210191000_video_upload_and_processing_foundation` создан 2026-12-10 и применён к production 2026-12-11 командой `npx prisma migrate deploy`. Уже применённая миграция MVP не редактировалась. `prisma db push` не использовался. Пользователь явно разрешил это применение без предварительного backup. Railway application deploy и production R2 этим шагом не менялись.
4. `StorageModule`: клиент, presign, выбор bucket из окружения, запрет писать в лог URL и секреты. Реализован 2026-12-11. Upload API, worker и playback этим шагом не созданы.
5. API upload sessions по контрактам этого документа. Реализован 2026-12-14. Playback, retry-processing, `GET /api/videos/:videoId`, комнатный список и `DELETE` этим шагом не созданы.
6. Sweeper и reconciliation для сессий и неоднозначных операций R2. Реализованы 2026-12-14 для upload sessions. Глобальная очистка soft-deleted видео не входит.
7. Очередь обработки в PostgreSQL. Реализована 2026-12-14 (PV-VIDEO-008.2).
8. FFmpeg worker вторым entrypoint. Инфраструктура процесса добавлена 2026-12-14 (PV-VIDEO-008.1). Локальный pipeline на изолированной тестовой базе и `pacificvido-dev-videos` добавлен PV-VIDEO-008.3. API transcode не выполняет. Railway worker не развёрнут. Production processing выключен.
9. Playback и `canView` по DB-019 в редакции 2026-12-07.
10. Физическое удаление через 30 дней. Политика уже принята, реализация остаётся своим этапом.
11. Unit, integration и e2e из раздела тестирования.
12. Интеграция frontend. В эту задачу она не входит.
13. Проверка в браузере на development bucket.
14. Отдельное согласование production deploy приложения и production R2. Миграция фундамента загрузки уже применена 2026-12-11. Следующее изменение production DB и любое изменение production R2 по-прежнему требуют отдельного задания.

## Открытые технические риски

- Production-миграция 2026-12-11 применена без `pg_dump` и без Railway Snapshot: так явно решил пользователь. Prisma не снимает уже зафиксированный DDL. Возврат схемы без копии — отдельная разрушительная операция и этим этапом не разрешена. Сохранность строк подтверждена только неизменными `count(*)` и отсутствием в SQL операций над существующими строками.
- `prisma migrate diff` от production к `schema.prisma` по-прежнему содержит `DROP CONSTRAINT` для `room_video_restrictions_member_fk`, `room_video_restrictions_placement_fk` и `video_comments_parent_video_fk`. Результат diff применять нельзя.
- Presigned `UploadPart`, подпись `Content-Length`, чтение ETag из браузера и потеря ответа complete проверены на development R2. Ограничения `UploadId`, CORS на ошибочном PUT и abort после complete записаны в отчёте PV-VIDEO-004.
- CPU, RAM, диск и таймаут остановки Railway не измерены. Локальный синтетический прогон FFmpeg и отдельный локальный pipeline записаны в [video-worker.md](video-worker.md) и не являются замером Railway. Для худшего случая 2 GiB и 60 минут предварительный расчёт временного диска — 14 GiB: предел выхода 1,25 потолка битрейта плюс 1 MiB и вторая копия для Fast Start. 14 GiB не переведены в Accepted. Dockerfile worker — NOT VERIFIED.
- Отмена job не меняет `processing_status`. Видео может остаться `PROCESSING` без активной job. Отдельного перехода нет.
- Производные объекты неуспешной попытки удаляются только по точному ключу и metadata. Неизвестный commit их не удаляет. Отложенный sweeper реализован и выключен, пока нет отдельного подтверждения на development bucket. Оригинал и его квота не снимаются.
- Process-local rate limit не защищает несколько экземпляров API. Горизонтальное масштабирование без общего limiter рано.
- Уже выданная подпись живёт до 5 минут после отзыва доступа. Это принятое следствие DB-111, не новый обход.
- Неизвестный результат R2 требует reconciliation. Автоматическое удаление в этом состоянии было бы потерей данных, поэтому восстановление сложнее простого retry.
- Независимые выкладки API и worker могут на короткое время разойтись по версии контракта job.
- Существование `pacificvido-dev-videos` подтверждено `HeadBucket` в отчёте PV-VIDEO-004. Существование `pacificvido-prod-videos` этой записью не проверялось.
