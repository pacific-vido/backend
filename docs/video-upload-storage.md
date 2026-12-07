# Video Upload и Storage

Нормативный документ PV-VIDEO-003 от 2026-12-07. Он фиксирует архитектуру, которую пользователь согласовал после PV-VIDEO-001 и PV-VIDEO-002. Журнал DB остаётся в [database-decisions.md](database-decisions.md). Правила уже существующих таблиц — в [database-design.md](database-design.md). Этот документ не заменяет их и не является разрешением менять схему, Railway или Cloudflare R2.

Код загрузки, Prisma-модели сессий и jobs, миграция, bucket и worker ещё не созданы. Утверждение архитектуры не означает, что Railway, FFmpeg или development bucket уже проверены.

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

Назначение колонок, без миграции:

| SQL | Смысл |
| --- | --- |
| `id` | UUID сессии |
| `video_id` | Видео. `ON DELETE RESTRICT` |
| `owner_id` | Владелец на момент создания. Совпадает с `videos.owner_id`. Нужен для уникальности `Idempotency-Key` |
| `status` | Автомат ниже |
| `r2_upload_id` | Идентификатор multipart. Пуст, пока `CreateMultipartUpload` не подтверждён. В ответ API не кладётся отдельно от presigned URL |
| `storage_key` | Серверный ключ. Клиенту не отдаётся |
| `declared_byte_size` | Заявленный размер оригинала, резерв квоты |
| `part_size_bytes` | Размер части, выбранный сервером |
| `mime_type` | Заявленный MIME |
| `file_fingerprint` | Необязательная клиентская метка файла. Не заменяет FFprobe |
| `expires_at` | Срок сессии |
| `operation_id` | Текущая внешняя операция complete или abort |
| `fence` | Монотонный номер lease |
| `lease_until` | Срок lease текущей операции |
| `failure_code` | Причина терминального отказа, включая отмену |
| `idempotency_key` | Ключ создания этой сессии |
| `created_at`, `updated_at`, `completed_at` | Время |

Одна активная сессия на видео: частичный уникальный индекс по `video_id` для статусов `INITIALIZING`, `OPEN`, `COMPLETING`, `ABORTING`. Уникальность `(owner_id, idempotency_key)`. Ключ объекта подчиняется тем же правилам, что `video_files_storage_key_chk`, и начинается с `videos/`.

### video_processing_jobs

| SQL | Смысл |
| --- | --- |
| `id` | UUID job |
| `video_id` | Видео. `ON DELETE RESTRICT` |
| `status` | `PENDING`, `RUNNING`, `SUCCEEDED`, `FAILED` |
| `attempts`, `max_attempts` | Счётчик и предел |
| `run_after` | Не раньше этого момента |
| `lease_until`, `fence`, `leased_by` | Захват и ограждение |
| `permanent` | Повтор запрещён |
| `last_error_code` | Код последней ошибки без текста драйвера и без секретов |
| `created_at`, `updated_at`, `started_at`, `finished_at` | Время |

Одна активная job на видео: частичный уникальный индекс по `video_id` для `PENDING` и `RUNNING`. Индекс захвата — ожидающие job с `run_after <= now()`. Индексы sweeper — по статусу сессии и `lease_until` / `expires_at`.

`CHECK`, триггеры и сырой SQL, которые Prisma не выражает, дописываются в будущую миграцию по DB-016. Уже существующие триггеры эта миграция обязана сохранить. Сама миграция этим документом не создаётся.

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
  ABORTING --> ABORTED: abortConfirmed
  ABORTING --> FAILED: abortNeedsReconciliation
```

`COMPLETED`, `ABORTED`, `EXPIRED` и `FAILED` терминальны. Повтор complete уже завершённой сессии возвращает тот же результат. Complete после abort и abort после complete — конфликт. В `COMPLETING` новый abort не стартует, пока reconciliation не определит результат. Истёкшая `OPEN` сессия URL не получает. Sweeper переводит её в `EXPIRED` и вызывает `AbortMultipartUpload`, если `r2_upload_id` известен.

`INITIALIZING` без `r2_upload_id` после потери процесса не удаляет неизвестный объект: идентификатор multipart приложению неизвестен. Такую сессию sweeper переводит в `FAILED`. Брошенный multipart без сохранённого id остаётся обязанностью lifecycle development bucket, и этот lifecycle ещё не проверен.

Job: `PENDING` → `RUNNING` → `SUCCEEDED`, либо `RUNNING` → `PENDING`, если lease истёк и попытки остались, либо `RUNNING` → `FAILED`. Heartbeat продлевает `lease_until` только при своём `fence` и не увеличивает `attempts`. Устаревший fence не публикует `READY`.

Порядок блокировок записи: строка пользователя, затем комната, если она участвует, затем видео, затем сессия или job. Глобальный advisory lock администратора эти пути не берут. Вызов R2 внутри транзакции запрещён.

Complete и abort:

1. Короткая транзакция ставит `COMPLETING` или `ABORTING`, новый `operation_id`, увеличивает `fence` и пишет `lease_until`.
2. Вне транзакции выполняются `ListParts`, `CompleteMultipartUpload` или `AbortMultipartUpload`, затем `HeadObject`, где он нужен.
3. Короткая финальная транзакция применяется только если `fence` и `operation_id` всё ещё те же, видео не получило `deleted_at`, а владелец не `disabled`.
4. Если ответ R2 потерян, сессия остаётся в промежуточном статусе. Объект из-за неизвестного результата не удаляется. Следующий проход сверяет `ListParts`, `HeadObject` и строку `video_files`.

`READY` записывается одной транзакцией вместе с метаданными rendition, thumbnail и poster и только если `HeadObject` подтвердил все три обязательных объекта, fence актуален, job ещё `RUNNING`, видео не удалено. Частичный набор производных `READY` не ставит.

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

Создаёт видео и первую upload session. Заголовок `Idempotency-Key` обязателен. Тело: `title`, необязательный `description`, `declaredByteSize`, `mimeType`, необязательные `roomId` и `fileFingerprint`. `partSize` клиент не присылает.

Право: аутентифицированный пользователь без `disabled_at`. С `roomId` актёр должен быть `OWNER` или `EDITOR` этой комнаты. `VIEWER` — 403. Чужая комната — 404.

Успех — 201: `videoId`, `sessionId`, `partSize`, `expiresAt`, `parts[]` с `partNumber` и `url`. Повтор того же ключа тем же пользователем возвращает 200 и тот же ресурс, не второй ролик. Тот же ключ с другим телом — 409 `IDEMPOTENCY_CONFLICT`. Нет ключа — 400 `IDEMPOTENCY_KEY_REQUIRED`. Квота и число активных сессий — 409 `QUOTA_EXCEEDED` или `UPLOAD_LIMIT`.

После commit API вызывает `CreateMultipartUpload`. Отказ R2 переводит сессию и видео в `FAILED` и не оставляет клиенту URL. Потеря ответа после успеха чинится повтором с тем же ключом.

### `POST /api/videos/:videoId/uploads`

Новая сессия того же видео. `Idempotency-Key` обязателен. Тело может повторить `declaredByteSize`, `mimeType` и `fileFingerprint`. Разрешено владельцу, только если нет активного сеанса и нет строки `ORIGINAL`: видео ещё `UPLOADING` после оборванной сессии или `FAILED` без записанного оригинала. Замена уже записанного оригинала — 409 `RETRY_NOT_ALLOWED` (VIDEO-018).

### `GET /api/videos/:videoId/uploads/:sessionId`

Состояние для владельца: `status`, `declaredByteSize`, `partSize`, `expiresAt`, `resumable`, `confirmedParts[]` с номерами и ETag из `ListParts`, `failureCode`. Пагинация `ListParts` скрыта сервером. Несовпадение `fileFingerprint` даёт `resumable: false` и не выдаёт URL. Очистка `LocalStorage` этот маршрут не ломает: клиент заново передаёт идентификаторы и метку файла.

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

Переменные окружения, без значений в репозитории: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_ENDPOINT`. У development и production разные значения. Старт production отвергает bucket `pacificvido-dev-videos` и наоборот. Development отвергает `pacificvido-prod-videos`. Имена секретов в логи и ответы не попадают, значения тоже. Этих переменных в коде ещё нет. Этот документ bucket не создаёт и их существование не проверяет.

Тесты очистки и checklist multipart используют только `pacificvido-dev-videos`. Production bucket в тестах запрещён.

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

CRF, preset, maxrate, предел FPS, отказ на 3840 пикселях, одна job на процесс, размер части, TTL части, TTL сессии, heartbeat, lease и число попыток остаются configurable initial defaults / pending validation. Ни одно из этих чисел не объявляется проверенным.

Рекомендуемые стартовые операционные значения до замера: часть 16 MiB, подпись части 15 минут, сессия 24 часа, heartbeat чаще lease, lease несколько минут, не больше 3 попыток на восстановимую ошибку. Permanent error попытки не тратит до бесконечности.

## Проверки перед реализацией

Реальная загрузка и реальный transcode не включаются, пока свой gate не пройден. Этот документ ни один gate пройденным не считает.

### Development R2

Только `pacificvido-dev-videos`. Production bucket не используется. Проверить:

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

Integration, против отдельной тестовой PostgreSQL и изолированного хранилища, не production: транзакции создания и complete; `SKIP LOCKED`; lease и fence; multipart; reconciliation после потерянного ответа; очистка, которая не удаляет объект с неизвестным результатом и не удаляет ключ из `video_files`; FFprobe и FFmpeg на коротком синтетическом файле. Подмена Prisma не заменяет этот прогон. Отсутствие бинаря FFmpeg не позволяет считать pipeline проверенным.

E2E: успешная загрузка, resume, abort, complete, retry, ошибка R2, ошибка PostgreSQL, рестарт worker, soft delete, физическое удаление после 30 дней на изолированном хранилище, отзыв роли, приватность комнаты, запрет `SUPER_ADMIN` без членства, отсутствие playback URL до `READY`.

Checklist development R2 выполняется отдельно и не подменяется e2e на MinIO.

## План реализации

Порядок следующий. Шаг нельзя начинать раньше его gate, если gate для него указан.

1. Проверка development R2 по checklist выше. Production bucket не трогать.
2. Проверка Railway и FFmpeg по checklist выше. Не считать её уже выполненной.
3. Подготовка Prisma migration для двух новых таблиц. Это отдельное следующее задание. Его можно начать только после явного разрешения пользователя. Уже применённую миграцию MVP не редактировать. `prisma db push` не использовать. Production PostgreSQL не мигрировать, пока нет отдельного согласования.
4. `StorageModule`: клиент, presign, выбор bucket из окружения, запрет писать в лог URL и секреты.
5. API upload sessions по контрактам этого документа.
6. Sweeper и reconciliation для сессий и неоднозначных операций R2.
7. Очередь обработки в PostgreSQL.
8. FFmpeg worker вторым entrypoint. Текущий процесс API transcode не выполняет.
9. Playback и `canView` по DB-019 в редакции 2026-12-07.
10. Физическое удаление через 30 дней. Политика уже принята, реализация остаётся своим этапом.
11. Unit, integration и e2e из раздела тестирования.
12. Интеграция frontend. В эту задачу она не входит.
13. Проверка в браузере на development bucket.
14. Отдельное согласование production deploy. До него production DB и production R2 не изменять.

## Открытые технические риски

- Presigned `UploadPart`, подпись `Content-Length`, CORS для ETag и потеря ответа на Cloudflare R2 не проверены.
- CPU, RAM, диск, пакеты FFmpeg и таймаут остановки Railway не измерены. Начальные 2 GiB, 20 GiB, 60 минут и профиль CRF/`veryfast` могут не поместиться.
- Process-local rate limit не защищает несколько экземпляров API. Горизонтальное масштабирование без общего limiter рано.
- Уже выданная подпись живёт до 5 минут после отзыва доступа. Это принятое следствие DB-111, не новый обход.
- Неизвестный результат R2 требует reconciliation. Автоматическое удаление в этом состоянии было бы потерей данных, поэтому восстановление сложнее простого retry.
- Независимые выкладки API и worker могут на короткое время разойтись по версии контракта job.
- Существование bucket `pacificvido-dev-videos` и `pacificvido-prod-videos` этой записью не подтверждено.
