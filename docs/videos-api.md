# Videos API

Реализация PV-VIDEO-007 от 2026-12-14. Нормативные правила остаются в [video-upload-storage.md](video-upload-storage.md). Этот файл описывает то, что отвечает текущий Nest API. Playback, retry, удаление видео, комнатный список и worker сюда не входят.

## Маршруты

Все маршруты требуют Bearer access token. Ответы несут `Cache-Control: no-store`.

| Метод и путь | Успех | Кто |
| --- | --- | --- |
| `GET /api/videos` | 200 | Любой активный пользователь, только свои ролики |
| `POST /api/videos` | 201, повтор 200 | Владелец из JWT. С `roomId` — `OWNER` или `EDITOR` комнаты |
| `POST /api/videos/:videoId/uploads` | 201, повтор 200 | Владелец видео, если оригинала ещё нет |
| `GET /api/videos/:videoId/uploads/:sessionId` | 200 | Владелец видео |
| `POST /api/videos/:videoId/uploads/:sessionId/parts` | 200 | Владелец, сессия `OPEN` |
| `POST /api/videos/:videoId/uploads/:sessionId/complete` | 200 | Владелец |
| `POST /api/videos/:videoId/uploads/:sessionId/abort` | 200 | Владелец |

`SUPER_ADMIN` и `MODERATOR` не обходят владение видео и членство в комнате. `VIEWER` получает 403 `FORBIDDEN`. Чужая комната и чужое видео — 404 `NOT_FOUND`. Заблокированный пользователь — 401.

## Создание

`Idempotency-Key` — обязательный UUID. Тело `POST /api/videos`:

- `title`, 1–200 символов после trim;
- необязательный `description`, до 5000;
- `declaredByteSize`, десятичная строка или безопасное целое, от 1 до 2 GiB;
- `mimeType`: `video/mp4`, `video/quicktime` или `video/webm`;
- `fileFingerprint`, 64 строчных hex;
- необязательный `roomId`.

Клиент не присылает `ownerId`, `bucket`, `storageKey`, `uploadId`, `processingStatus`, `moderationStatus` и размер части. Лишние поля — 400.

Новое видео `PRIVATE` и `UPLOADING`. Ключ хранилища — `videos/{videoId}/original/{sessionId}`. Файл не больше 16 MiB уходит одной частью этого размера. Больший файл режется по 16 MiB, последняя часть короче. 2 GiB дают 128 частей.

Ответ создания: `videoId`, `sessionId`, `status`, `processingStatus`, `partSize`, `partCount`, `expiresAt`, `failureCode`, `parts[]`. Элемент части: `partNumber`, `url`, `contentLength`. Размеры — десятичные строки. В JSON нет полей `uploadId`, `storageKey` и `bucket`. Сам presigned URL содержит ключ в пути и `uploadId` в query: иначе R2 не примет часть. API не пишет URL в PostgreSQL и не пишет его в лог.

`GET` сессии добавляет `declaredByteSize`, `resumable`, `confirmedParts[]` (`partNumber`, `etag`, `size`), `confirmedByteSize` и `progress` от `0.0000` до `1.0000`. Чужой fingerprint даёт `resumable: false` и пустой список частей. `POST .../parts` и complete с чужим fingerprint — 409 `CONFLICT`.

`GET /api/videos` возвращает `items[]` и `pageInfo` (`page`, `limit`, `total`, `totalPages`). При `total = 0` страниц 0. `failureCode` берётся из `errorCode` последней сессии: у `videos` такой колонки нет, схема не менялась.

## Ошибки

Тело `{ statusCode, message, code }`. Имена из задания сопоставлены с уже принятыми кодами, а не добавлены рядом:

| Задание | Код ответа | HTTP |
| --- | --- | --- |
| `VIDEO_NOT_FOUND` | `NOT_FOUND` | 404 |
| `VIDEO_FORBIDDEN` | `FORBIDDEN` | 403 |
| чужая комната или чужое видео | `NOT_FOUND` | 404 |
| `VIDEO_QUOTA_EXCEEDED` | `QUOTA_EXCEEDED` | 409 |
| `VIDEO_FILE_TOO_LARGE` | `VALIDATION` | 400 |
| `VIDEO_ACTIVE_SESSION_LIMIT` | `UPLOAD_LIMIT` | 409 |
| `VIDEO_UPLOAD_EXPIRED` | `SESSION_CLOSED` | 409 |
| `VIDEO_FILE_MISMATCH`, `VIDEO_PARTS_INCOMPLETE`, `VIDEO_PARTS_MISMATCH`, `VIDEO_UPLOAD_CONFLICT` | `CONFLICT` | 409 |
| `VIDEO_IDEMPOTENCY_CONFLICT` | `IDEMPOTENCY_CONFLICT` | 409 |
| нет ключа | `IDEMPOTENCY_KEY_REQUIRED` | 400 |
| `VIDEO_RATE_LIMITED` | `RATE_LIMITED` | 429 |
| `STORAGE_NOT_CONFIGURED` | `STORAGE_NOT_CONFIGURED` | 503 |
| результат R2 не подтверждён | `CONFLICT` | 503 |

Сырые ошибки Prisma и SDK, ключи, `uploadId` и подписанные URL в тело ошибки не входят.

## Квоты и идемпотентность

Начальные значения, не Accepted: оригинал до 2 GiB, квота оригиналов 20 GiB, 2 активные сессии, часть 16 MiB, подпись части до 900 секунд и не дольше сессии, сессия 24 часа, lease операции 3 минуты, grace для `INITIALIZING` 2 минуты. Квота считает зарегистрированные `ORIGINAL`, включая мягко удалённые, и `declaredByteSize` сессий `INITIALIZING`, `OPEN`, `COMPLETING`, `ABORTING` без оригинала. Проверка и вставка идут в одной транзакции под блокировкой пользователя.

Одинаковые ключ и канонический hash значимых полей возвращают ту же сессию. Другое тело — 409. Гонка опирается на уникальный индекс `(initiated_by_id, idempotency_key)`, не только на чтение до вставки.

Повторная выдача URL частей ограничена 30 запросами в 60 секунд на пользователя в одном процессе. Общий Redis нет. Ответ создания подписывает все части и в этот счётчик не входит.

## Состояние и восстановление

`OPEN` переходит в `COMPLETING` или `ABORTING` короткой транзакцией с новым `fence`, `operationId` и `leaseUntil`. R2 вызывается после commit. Финальная запись требует тот же fence. Устаревший fence откатывает транзакцию.

Первый complete передаёт `ifNoneMatch: true`. `STORAGE_PRECONDITION_FAILED`, таймаут и `STORAGE_OPERATION_UNCERTAIN` не удаляют объект и не вызывают abort. Сессия остаётся `COMPLETING`. Совпадение размера не доказывает, что объект принадлежит сессии. Регистрация `ORIGINAL` требует metadata `pv-session` с id этой сессии или ETag, который только что вернул успешный conditional complete. Чужой объект того же размера оставляет сессию `COMPLETING` или `ABORTING`: `ORIGINAL` не пишется, объект не удаляется, резерв квоты не снимается. Клиентский `fileFingerprint` для этой проверки не используется. Повторный complete уже `COMPLETED` сессии возвращает тот же результат без второго `ORIGINAL` и второй job.

`COMPLETING` возвращается в `OPEN` только если части не сошлись и `CompleteMultipartUpload` не вызывался.

Abort при объекте, который принадлежит этой сессии, ставит `FAILED` / `ABORT_OBJECT_REMAINS`, регистрирует `ORIGINAL`, видео `FAILED`, job не создаёт и объект не удаляет. Подтверждённое отсутствие после abort ставит `ABORTED` / `UPLOAD_ABORTED`. Если объект того же размера чужой или его принадлежность не доказана, сессия остаётся `ABORTING`.

Если во время уже подтверждённого complete видео удалили или пользователя заблокировали, `ORIGINAL` регистрируется, сессия `COMPLETED`, job не создаётся. Удалённое видео остаётся `UPLOADING`.

Sweeper в одном процессе обрабатывает зависший `INITIALIZING`, истёкший `OPEN`, зависшие `COMPLETING` и `ABORTING`. Пакет 10, параллельность 2, интервал 60 секунд, второй цикл не стартует поверх первого. Ошибка цикла не останавливает процесс. Блокировки базы не держатся во время R2. Истёкшая `OPEN` сессия снимает резерв только после подтверждённого abort multipart и повторного `HeadObject` без объекта. Поздний объект или неопределённый head оставляют сессию `OPEN`. Таймер не стартует при `NODE_ENV=test`, `UPLOAD_SWEEPER=off` или выключенном R2. Неизвестные объекты sweeper не удаляет.

## Проверки

Юнит-тесты: `npm test`.

Локальная PostgreSQL, не production. База должна быть на localhost, имя содержит `test`, и URL не совпадает с `DATABASE_URL` приложения:

```text
INTEGRATION_DATABASE_CONFIRM=pacificvido-integration
INTEGRATION_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/pacificvido_pg18_foundation_test
npm run test:integration:db
```

HTTP e2e личной библиотеки использует ту же базу и подставное хранилище. Без этих переменных `test/videos.e2e-spec.ts` пропускается, и пропуск не считается успехом:

```text
npm run test:e2e
```

Реальный pipeline на `pacificvido-dev-videos` требует оба подтверждения. Он не читает `DATABASE_URL` из `.env`:

```text
R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos
npm run test:integration:r2 -- test/r2/upload-pipeline.suite.ts
```

Синтетический объект не доказывает, что файл декодируется. FFmpeg и playback этим этапом не проверялись.

Без переменных `R2_*` существующие маршруты стартуют. `GET /api/videos` отвечает, а `POST /api/videos` возвращает 503 `STORAGE_NOT_CONFIGURED`.

CORS API разрешает `Authorization`, `Content-Type` и `Idempotency-Key` только для origin из `FRONTEND_URL`. `credentials: true` не сочетается с `*`. CORS бакета Cloudflare R2 этим заголовком не менялся.
