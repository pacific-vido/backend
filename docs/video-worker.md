# Video Worker

Запись этапов PV-VIDEO-008.1–008.6. 008.1 — инфраструктура отдельного процесса. 008.2 добавляет очередь: захват `SKIP LOCKED`, lease, heartbeat, fence, retry, recovery и cancellation. 008.3 подключает реальный processor: поток оригинала из development R2, FFprobe, FFmpeg, thumbnail, poster и атомарную публикацию `SUCCEEDED` / `READY`. 008.4 добавляет отложенную очистку производных и потолок диска. 008.5 подтвердил сборку и запуск `Dockerfile.worker` на Railway. 008.6 разделяет локальную очередь, удалённый staging и production processing. Production processing не активирован. Application pipeline на Railway не запускался.

API по-прежнему запускается через `npm run start:prod` (`node dist/main.js`). `railway.json` не менялся.

## Архитектура

Entrypoint: `src/worker.ts`, после сборки `dist/worker.js`.

`WorkerModule.forRoot()` поднимает только свой `ConfigModule`. Он не импортирует `AppModule`, `AuthModule`, `RoomsModule`, `VideosModule`, `DatabaseModule` и не создаёт `UploadSweeperService` или `PrismaService`. Файл `.env` не читается (`ignoreEnvFile: true`). `DATABASE_URL` worker не открывает.

`WorkerModule.forQueue()` открывает отдельный `QueueDatabase`. В режиме `local` это те же проверки, что у integration tests. Режим `remote-staging` в `forQueue` отказывается стартовать: staging требует pipeline. Обычный `startWorker()` без флагов pipeline передаёт `processor: null` и jobs не захватывает. Выключенная очередь не открывает соединение, даже если в окружении лежит удалённый URL.

`WorkerModule.forPipeline()` подключает `VideoProcessor` только после разрешённой очереди, `WORKER_PIPELINE=on`, `WORKER_PIPELINE_CONFIRM=pacificvido-pipeline` и bucket этого режима. Local и staging используют `pacificvido-dev-videos`. Production canary или явный general scope использует `pacificvido-prod-videos` и дополнительно требует release token. Локальный режим требует `NODE_ENV`, отличный от `production`. Удалённый staging требует свой режим и свои подтверждения и может работать при `NODE_ENV=production` образа. Модуль не импортирует `AppModule`.

`PROCESSING_QUEUE_ENABLED` равен `false`. Без включённого pipeline mode `processingReady` остаётся `false`. С включённым mode он становится `true` только вместе с инфраструктурой, `SELECT 1` и `HeadBucket` на bucket этого режима. Выключенный production не сообщает готовность обрабатывать jobs.

Ограничение протоколов FFmpeg и проверка пути не заменяют изоляцию недоверенного медиафайла на уровне контейнера.

## Локальный запуск

Бинарники лежат вне Git, в `tools/ffmpeg/`. Глобальный `PATH` не меняется. Worker не подхватывает `backend/.env`, поэтому переменные задаются в окружении процесса:

```text
npm run worker:dev
npm run worker:build
npm run worker:start
```

`worker:build` — это `nest build` и не вызывает `prisma generate`. Полный `npm run build` генерирует клиент и тоже собирает `dist/worker.js`. `npm run start:prod` остаётся запуском API.

Пример локального процесса, без базы и без R2:

```text
FFMPEG_PATH=<absolute path to ffmpeg.exe>
FFPROBE_PATH=<absolute path to ffprobe.exe>
VIDEO_TEMP_DIR=<absolute directory, not a drive root>
WORKER_LISTEN_HOST=127.0.0.1
WORKER_PORT=3010
node dist/worker.js
```

## FFmpeg и FFprobe

На машине не было пригодного FFmpeg в `PATH`. Сборка Playwright не использовалась.

Скачан архив, указанный на странице Windows-сборок ffmpeg.org:

- источник: `https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip`
- сборка: FFmpeg 9.1 essentials, `ffmpeg-9.1-essentials_build-www.gyan.dev`, 2026-11-20
- SHA-256 архива: `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd` (совпал с опубликованным)
- лицензия: статическая сборка GPL, потому что в неё входит libx264 и другие GPL-библиотеки. Бинарники в Git не коммитятся. Запуск процесса — не связывание приложения с FFmpeg
- в сборке также есть libcurl, libssh и libsrt, поэтому список протоколов ограничен `file`

Проверены не только строки `-version`. В наличии и используются: libx264, встроенный AAC (`aac`, не только `aac_mf`), libwebp, muxer MP4, demuxer `mov` и `webm`, фильтры `scale`, `fps` и `format`. Fast Start проверяется по ящикам MP4 (`moov` раньше `mdat`), а не по наличию аргумента. WebP проверяется по сигнатуре RIFF/WEBP.

## Конфигурация

Отдельная проверка окружения. Неизвестные ключи API не отклоняет, и эти переменные запуск API не меняют. Worker их требует в своём процессе.

| Переменная | Начальное значение |
| --- | --- |
| `FFMPEG_PATH`, `FFPROBE_PATH` | абсолютный путь к файлу, не symlink |
| `VIDEO_TEMP_DIR` | абсолютный каталог, не корень диска |
| `WORKER_PORT` | 3010 |
| `WORKER_LISTEN_HOST` | `127.0.0.1` или `0.0.0.0` |
| `WORKER_CONCURRENCY` | 1, другое значение отвергается |
| `WORKER_LEASE_SECONDS` | 60 |
| `WORKER_HEARTBEAT_SECONDS` | 20, должно быть меньше lease |
| `WORKER_MAX_ATTEMPTS` | 3 |
| `WORKER_SHUTDOWN_TIMEOUT_SECONDS` | 30 |
| `WORKER_POLL_INTERVAL_MS` | 1000, целое от 100 до 60 000 |
| `VIDEO_PROBE_TIMEOUT_SECONDS` | 60 |
| `VIDEO_ENCODE_TIMEOUT_SECONDS` | 7200 |
| `WORKER_PROCESSING_QUEUE` | `off`. Значение `on` включает только проверку подключения |
| `WORKER_QUEUE_CONFIRM` | пусто. Для очереди нужно `pacificvido-queue` |
| `WORKER_DATABASE_MODE` | пусто или `local`. `remote-staging` и `production` — отдельные режимы. Production без release token не стартует |
| `WORKER_DATABASE_URL` | пусто. Это не `DATABASE_URL` приложения |
| `WORKER_STAGING_CONFIRM` | пусто. Для staging нужно `pacificvido-remote-staging` |
| `WORKER_STAGING_ISOLATION_CONFIRM` | пусто. Для staging нужно `pacificvido-staging-isolated` |
| `WORKER_STAGING_DATABASE_HOST` | пусто. Обязателен в staging и должен совпасть с URL |
| `WORKER_STAGING_DATABASE_PORT` | пусто. В staging только `5432` |
| `WORKER_STAGING_DATABASE_NAME` | пусто. Обязателен в staging и должен совпасть с URL |
| `WORKER_PIPELINE` | `off`. Значение `on` разрешает реальный processor только вместе со следующим флагом |
| `WORKER_PIPELINE_CONFIRM` | пусто. Для pipeline нужно `pacificvido-pipeline` |
| `R2_BUCKET` | local и staging: только `pacificvido-dev-videos`. Production: только `pacificvido-prod-videos` |
| `FFMPEG_THREADS` | 2, целое от 1 до 8. Не Accepted |
| `WORKER_ORPHAN_SWEEP` | `off`. `on` только вместе со следующим флагом и development pipeline |
| `WORKER_ORPHAN_SWEEP_CONFIRM` | пусто. Для удаления нужно `pacificvido-orphan-sweep` |
| `WORKER_ORPHAN_GRACE_SECONDS` | 7200, целое от 60 до 86 400 |
| `WORKER_PRODUCTION_PROCESSING` | `off`. Значение `on` само по себе отказ. Нужен release token и явно выбранный scope из [production-video-rollout.md](production-video-rollout.md) |

Lease, heartbeat, backoff и интервал опроса исполняются очередью и остаются preliminary. В Accepted они не переведены.

Очередь выключена, пока нет `WORKER_PROCESSING_QUEUE=on` и `WORKER_QUEUE_CONFIRM=pacificvido-queue`. Выключенная очередь не читает режим и не подключается. Включённая локальная очередь дополнительно требует явный `WORKER_DATABASE_URL`: хост `localhost`, `127.0.0.1` или `::1`, имя содержит `test` и не содержит `prod`, URL отличается от `DATABASE_URL`. Файл `src/database/local-database-guard.ts` этим этапом не менялся. Удалённый хост в локальном режиме отвергается, даже если в имени есть `test` или `dev`.

Удалённый staging — отдельный режим. Нужны сразу: `WORKER_DATABASE_MODE=remote-staging`, `WORKER_STAGING_CONFIRM=pacificvido-remote-staging`, `WORKER_STAGING_ISOLATION_CONFIRM=pacificvido-staging-isolated`, очередь и pipeline с их подтверждениями, bucket `pacificvido-dev-videos`, пять переменных R2 и `WORKER_PRODUCTION_PROCESSING`, отличный от `on`. Хост URL должен заканчиваться на `.railway.internal`, порт — `5432`. Публичный proxy (`rlwy.net`, `railway.app`) и локальный хост отвергаются. Имя и хост не должны содержать `prod`. Объявленные `WORKER_STAGING_DATABASE_HOST`, `WORKER_STAGING_DATABASE_PORT` и `WORKER_STAGING_DATABASE_NAME` должны совпасть с URL. Цель должна быть в `AGREED_STAGING_DATABASE_TARGETS`. Этот список пуст: ни одна удалённая база сейчас не согласована. Слово `test` или `dev` в имени базы согласием не является. Совпадение с `DATABASE_URL`, если эта переменная задана, отвергается. `WORKER_DATABASE_MODE=production` — отдельный режим и описан в [production-video-rollout.md](production-video-rollout.md). Без `WORKER_PRODUCTION_RELEASE=pacificvido-production-released` он отказывается до подключения.

Локальный pipeline дополнительно отвергает `NODE_ENV=production`. Staging при полном наборе флагов и bucket `pacificvido-dev-videos` может стартовать с `NODE_ENV=production` образа. Неполный staging при `NODE_ENV=production` и включённом pipeline отказывается стартовать. Без флагов очереди и pipeline worker jobs не захватывает. Worker по-прежнему не читает `backend/.env`.

Пул очереди ограничен: максимум 4 соединения, timeout подключения 5 секунд, idle 10 секунд. Это настройка адаптера очереди, не отдельный `pg.Pool` и не пул API. Если PostgreSQL недоступен при старте, процесс всё равно слушает порт, пишет только имя ошибки и не печатает URL. `GET /ready` остаётся 503, пока `SELECT 1` не проходит. Опрос очереди увеличивает паузу и не крутит busy loop.

## Проверка процесса

`GET /live` отвечает 200 и `{ "live": true }`, пока процесс слушает.

`GET /ready` различает `infrastructureReady` и `processingReady`. Без pipeline mode `processingReady` равен `false`, и HTTP-статус 503, даже если FFmpeg, каталог и место на диске в порядке. Если процесс открыл `QueueDatabase`, проверка добавляет `SELECT 1`. При включённом pipeline `processingReady` равен `true` только когда инфраструктура, PostgreSQL, `HeadBucket` и bucket этого режима вместе готовы. Тело ответа по-прежнему только два флага: путей, SQL, URL, ключей и сведений о видео в нём нет. `/api/health` у worker нет и у API не менялся.

Инфраструктурная готовность: оба бинарника запускаются, нужные encoders на месте, временный каталог создаётся и в нём не меньше 512 MiB. Это не порог диска для часового ролика. Доступность PostgreSQL не делает процесс готовым к обработке видео.

## Запуск FFmpeg

`child_process.spawn`, аргументы массивом, `shell: false`, исполняемый файл только из проверенной конфигурации. Stdin закрыт. Есть `AbortSignal`, timeout, код выхода и ошибка spawn. Stdout и stderr ограничены 1 MiB. После timeout процесс получает `taskkill /T`, затем через 5 секунд `taskkill /F /T`. На POSIX это SIGTERM и затем SIGKILL.

Окружение дочернего процесса — `TEMP`, `TMP` и на Windows `SystemRoot` / `WINDIR`. `DATABASE_URL`, `JWT_SECRET`, ключи R2 и почтовые секреты не передаются. `PATH` не передаётся.

Аргументы собирает сервер. Отклоняются URL, `://`, concat/hls/dash и другие сетевые форматы, `-protocol_whitelist` кроме `file`, `-safe 0`, filter scripts, абсолютные пути, `..` и расширения плейлистов. Если есть `-i`, обязателен `-protocol_whitelist file`. Рабочий каталог — каталог попытки внутри `VIDEO_TEMP_DIR`. Полная команда в лог не пишется. Текст stderr не попадает в код ошибки и не предназначен для ответа API.

## Временные файлы

Каталог попытки: `{VIDEO_TEMP_DIR}/{jobId}/attempt-{attempt}/`. Имена задаёт сервер: `original.input`, `rendition.mp4`, `thumbnail.webp`, `poster.webp`. Исходное имя пользователя на диск не пишется.

Проверяются UUID и номер попытки 1…10000. Выход за `VIDEO_TEMP_DIR` и удаление корня запрещены. Повторная очистка отсутствующего каталога ошибкой не считается. Запись-ссылка или junction снимается как ссылка и не обходится. Глобального удаления произвольных временных файлов нет.

На этой машине Windows отклонил создание junction и symlink (`Access is denied`) и из `cmd /c mklink /J`, и из `fs.symlink`. Тест поэтому подставляет запись каталога, которая сообщает, что она ссылка, и отдельно путь, чей `realpath` выходит из корня. Живой junction в этом прогоне не создавался.

## Предварительный профиль

MP4, H.264 через libx264, `yuv420p`, CRF 23, preset `veryfast`, `-maxrate 8M`, `-bufsize 16M`. Кадр вписывается в 1920×1080 или 1080×1920 по ориентации отображаемого кадра, пропорции сохраняются, размеры чётные, увеличения нет. FPS не выше 30 и не выше исходного. AAC 128 кбит/с только при аудиодорожке, иначе `-an`. `+faststart`. Thumbnail и poster — WebP, без увеличения.

Вход до encode: не больше 2 GiB, не длиннее 60 минут, длинная сторона не больше 3840. Иначе encode не начинается.

FFmpeg 9 не записывает устаревший тег `rotate` в MP4. Тест поворота ставит матрицу отображения в `tkhd`. FFprobe читает её как side data `rotation: -90`, разбор трактует это как поворот на четверть оборота и меняет ширину с высотой. Автоповорот FFmpeg при encode не отключается.

Opt-in команда, не входящая в `npm test`:

```text
npm run test:ffmpeg
```

11 тестов 2026-12-14 прошли: 1920×1080 с аудио, 1080×1920, поворот, 1280×720 без аудио, FPS выше 30 и ниже 30, отсутствие upscale для 640×360, короткий 4K вниз до 1920×1080, повреждённый файл, длинная сторона 4096 до encode, остановка по `AbortSignal` и по timeout.

## Локальный benchmark

Это не замер Railway. Машина: Intel Core i5-8300H @ 2.30 GHz, 8 логических процессоров, ОЗУ 17 063 727 104 байт. Свободная память в момент прогона была около 2 GiB и как ёмкость не используется.

Короткий синтетический ролик 5 секунд, 1280×720, со звуком:

| | |
| --- | --- |
| Оригинал | 1 993 351 байт |
| Результат | 1 719 579 байт |
| Время | 2 558 мс |
| Пик каталога попытки | 3 716 044 байт |
| Потоки FFmpeg | значение по умолчанию, x264 сам выбирает число |

Отдельный односекундный 640×360 показал в логе x264 `threads=11`. Выборка рабочего набора процесса через PowerShell дала 2 088 960 байт. Это меньше правдоподобного пика libx264: опрос не успевает за кодированием в 2,6 с. Для оценки RAM эта цифра не используется.

На этом CPU 5 секунд 720p заняли 2,6 с, то есть примерно 2× реального времени. 1080p — около 2,25× пикселей 720p. Отсюда грубая оценка: на этом ноутбуке часовой 1080p `veryfast` близок к длительности ролика, а на 1–2 vCPU будет медленнее. Это экстраполяция одного короткого файла.

Для будущего Railway worker, как старт, а не как измеренный тариф: 2 vCPU, 2 GiB RAM и одна одновременная job. Меньше двух ядер для 1080p `veryfast` оставлять не стоит, пока нет замера на самом сервисе.

Прогон PV-VIDEO-008.4, 2026-12-15, та же машина, FFmpeg 9.1, аргументы профиля с `-threads 2`. Контрольный односекундный ролик с тем же списком аргументов записал в лог x264 `threads=2 lookahead_threads=1`. Четыре клипа ниже использовали тот же список. Это не Railway и не полный путь через R2: в таблице время encode и время encode вместе с thumbnail и poster. Время скачивания, загрузки и публикации для этих клипов — UNKNOWN. Пик памяти — `PeakWorkingSet64` процесса FFmpeg, снятый пока процесс был жив, а не одна выборка RSS Node.js.

| Клип | Оригинал | Rendition | Encode | Encode и изображения | Пик каталога | Пик working set FFmpeg |
| --- | --- | --- | --- | --- | --- | --- |
| 720p, 10 с, 1280×720, со звуком | 3 995 455 байт | 3 327 502 байт | 2 813 мс | 3 307 мс | 7 322 957 байт | 137 293 824 байт |
| 1080p, 10 с, 1920×1080, со звуком | 7 761 615 байт | 6 479 015 байт | 5 900 мс | 6 473 мс | 14 240 630 байт | 266 350 592 байт |
| Вертикальный 1080p, 10 с, 1080×1920, со звуком | 8 409 328 байт | 6 887 519 байт | 5 197 мс | 5 715 мс | 15 296 847 байт | 273 375 232 байт |
| 4K вниз до 1920×1080, 8 с, со звуком | 22 777 230 байт | 2 267 171 байт | 6 023 мс | 6 776 мс | 25 044 401 байт | 373 211 136 байт |

На этих коротких файлах 1080p занял около 0,6× длительности ролика. Это не экстраполяция на часовой ролик и не повод переводить 2 vCPU или 2 GiB RAM в Accepted. Пик working set 1080p около 254 MiB на этом CPU не доказывает, что 2 GiB хватит на часовой файл.

Отдельный прогон PV-VIDEO-008.3 — это полный pipeline, не отдельный вызов FFmpeg. Синтетический ролик 1 секунда, 1280×720, H.264, со звуком, на локальной PostgreSQL 18.7 и `pacificvido-dev-videos`. Это не замер Railway, и меньший rendition не является гарантией.

| | |
| --- | --- |
| Оригинал | 389 714 байт, 1 с, 1280×720, H.264 |
| Rendition | 330 955 байт |
| Thumbnail | 3 248 байт |
| Poster | 23 228 байт |
| Скачивание | 1 816 мс |
| FFprobe | 158 мс |
| Encode | 332 мс |
| Изображения | 397 мс |
| Загрузка производных | 5 133 мс |
| Полная обработка | 8 287 мс |
| Пик каталога попытки | 747 145 байт |
| RSS процесса | 213 680 128 байт, одна выборка, не пик FFmpeg |

## Временный диск

Потолок выхода — не доля оригинала. Часовой ролик у потолка 8 Мбит/с видео и 128 кбит/с аудио занимает 3 657 600 000 байт, даже если оригинал маленький. `+faststart` может держать вторую копию выхода. К этому добавляются оригинал, 8 MiB на thumbnail и poster и 1 GiB запаса. Перекодированный файл не обязан быть меньше оригинала.

Расчёт для длительности 60 минут:

| Оригинал | Пик одной попытки | Рекомендуемый том |
| --- | --- | --- |
| 100 MiB | 10 333 085 184 байт | 12 GiB |
| 500 MiB | 10 752 515 584 байт | 12 GiB |
| 1 GiB | 11 301 969 408 байт | 13 GiB |
| 2 GiB | 12 375 711 232 байт | 14 GiB |

Рекомендация — пик × 1,15, округление вверх до целого GiB. С PV-VIDEO-008.4 пик считает не потолок битрейта, а тот же предел, по которому encode останавливается: 1,25 этого потолка плюс 1 MiB, и вторую копию того же предела для Fast Start. Для оригинала 2 GiB и 60 минут это 14 GiB. Прежние 10 GiB и 12 GiB меньше этого пика. Часовой файл на диске не гонялся. 14 GiB остаются предварительной рекомендацией и не переведены в Accepted.

Перед скачиванием pipeline требует свободное место на пик часового ролика, даже если файл короткий: иначе 60-минутный оригинал был бы принят и упал бы уже после FFprobe. Скачивание обрывается, если пришло больше зарегистрированного размера, а размер больше 2 GiB до encode не доходит. После FFprobe порог пересчитывается по фактической длительности. Перед изображениями хватает резерва производных и 256 MiB. Во время encode свободное место должно покрывать остаток до предела выхода, вторую копию этого предела и 256 MiB. Нехватка диска — `PROCESSING_TEMPORARY`, не порча файла. Выход больше 1,25 потолка битрейта плюс 1 MiB останавливается как `MEDIA_TOO_COMPLEX`. `maxrate` размер файла не гарантирует. Системные лимиты Windows и Railway не менялись.

`FFMPEG_THREADS` по умолчанию 2 и принимается от 1 до 8. В команду входят `-filter_threads`, `-threads` до входа и `-threads` у libx264 или libwebp. Число CPU хоста само по себе потоки не увеличивает. Это предварительный лимит для будущего сервиса с 2 vCPU, не Accepted.

## Остановка

`SIGTERM` и `SIGINT` проходят через shutdown hooks Nest. Очередь перестаёт брать новые jobs, гасит таймеры polling и recovery и передаёт `AbortSignal` активному processor. Heartbeat держит lease, пока processor завершается в пределах `WORKER_SHUTDOWN_TIMEOUT_SECONDS`. Если безопасная запись не подтверждена, job остаётся `RUNNING`: `SUCCEEDED` не ставится и job сразу в `PENDING` не возвращается. Lease истекает, следующий recovery возвращает её в очередь. `attempts` не уменьшаются. Затем останавливаются дочерние процессы и удаляются каталоги попыток этого процесса. Соединение Prisma закрывается после остановки очереди.

На Windows остановка проверена через `app.close`. Это не проверка Linux `SIGTERM`. На POSIX дочерний процесс запускается в своей группе, и остановка шлёт сигнал группе (`SIGTERM`, затем `SIGKILL`). Этот путь на Linux не исполнялся. Если задан `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`, он должен быть больше `WORKER_SHUTDOWN_TIMEOUT_SECONDS` (сейчас 30 при draining 60). Иначе процесс отказывается стартовать. Две копии при redeploy по-прежнему разводятся lease и fence, а не числом реплик.

## Dockerfile

`Dockerfile.worker` подготовлен: Node 24.19.0, `npm ci` и `npm run build`, в runtime-образе пакет `ffmpeg` с проверкой libx264, libwebp, aac, ffprobe, muxer MP4, demuxer `mov` и `matroska`, фильтров `scale`, `fps` и `format`, протокола `file`, пользователь `node`, `STOPSIGNAL SIGTERM`, команда `node dist/worker.js`. `FFMPEG_THREADS=2` и `WORKER_ORPHAN_SWEEP=off` заданы в образе как предварительные значения. `NODE_ENV=production` в образе не включает production pipeline. `prisma migrate deploy` в образ не входит. Секретов в слоях нет. `.dockerignore` исключает `.env`, `tools`, `dist`, `node_modules` и `src/generated`.

PV-VIDEO-008.5 собрал этот Dockerfile на Railway и запустил процесс. PV-VIDEO-008.6 образ не пересобирал. Скрипты `dist/ffmpeg-runtime-verify.js` и `dist/worker-shutdown-check.js` появятся в контейнере только после следующей сборки. `railway.json` по-прежнему собирает API через Railpack и `npm run start:prod`. Отдельный `railway.worker.json` Railway сам к API не применяет.

## Railway

PV-VIDEO-008.5, service `video-worker-dev`, репозиторий `pacific-vido/backend`, ветка `main`, Railway Pro, одна реплика, публичного домена нет. InfrastructureReady = true. ProcessingReady = false. Очередь выключена.

Подтверждено на работающем контейнере:

- Debian Linux;
- FFmpeg 5.1.9 и FFprobe 5.1.9, libx264, AAC, libwebp;
- временный диск 25 GiB, свободно около 24 GiB;
- RAM в простое около 90 MiB, CPU в простое около 0;
- `FFMPEG_THREADS=2`, `WORKER_CONCURRENCY=1`, `PORT=3010`, healthcheck `/live`;
- потолок плана 32 vCPU / 32 GB RAM. Сервис на этот потолок не переводился.

Ручной smoke test записал пятисекундное 1280×720 H.264/AAC MP4 размером 1,7 MB и WebP thumbnail размером 2,9 KB. Это не прогон application pipeline: encode plan, process runner и media validation на Railway не исполнялись. Linux `SIGTERM` основного worker не отправлялся.

Локальная разработка остаётся на FFmpeg 9.1. Команды pipeline не используют `-hwaccel`, `-filter_complex` и `-fps_mode`. Перед `-i` стоит `-protocol_whitelist file`. Совместимость 5.1.9 с этими командами проверяет `npm run worker:verify:ffmpeg` (`node dist/ffmpeg-runtime-verify.js`) внутри контейнера, без PostgreSQL и R2. Локальный прогон 2026-12-15 на FFmpeg 9.1 прошёл: landscape с AAC и fast start, portrait без звука, rotation 270, fps=30, остановка по AbortSignal и по timeout. Проверка окружения дочернего процесса на Windows пропущена. Это не результат FFmpeg 5.1.9. Пока скрипт не прогнан на Railway, совместимость 5.1.9 с application pipeline не подтверждена. FFmpeg в образе не обновляется.

Безопасный SIGTERM — `npm run worker:verify:shutdown` (`node dist/worker-shutdown-check.js`). Он поднимает отдельный процесс на свободном порту и во временном каталоге, не равном `VIDEO_TEMP_DIR` worker и не равном порту 3010. Основной worker не получает сигнал. На Windows скрипт завершается без сигнала.

Пошаговое подключение staging PostgreSQL и R2 — в [railway-video-worker-deployment.md](railway-video-worker-deployment.md). Список `AGREED_STAGING_DATABASE_TARGETS` пуст, поэтому первая обработка видео на Railway ещё не разрешена.

## Pipeline

Код в `src/modules/video-processing/pipeline/`. Очередь из PV-VIDEO-008.2 не переписана. Processor использует существующие `ProcessRunner`, `planEncode`, `TemporaryStorage` и `StorageService`.

1. Job должна быть `RUNNING`, принадлежать этому worker, с тем же fence и живым lease. Видео существует, не удалено, `processingStatus = PROCESSING`, `sourceFileId` — `ORIGINAL` этого видео, bucket совпадает с bucket worker.
2. `HeadObject` сверяет размер с зарегистрированным `byteSize`. Тело качается потоком в `original.input`, не в `Buffer`. Факт больше ожидаемого размера обрывает загрузку. После записи размер файла обязан совпасть, иначе FFmpeg не запускается. Оригинал в R2 не удаляется.
3. FFprobe выбирает основную видеодорожку с наибольшей площадью и пропускает `attached_pic`. Поддерживаются контейнеры demuxer `mov` (MP4 и MOV), Matroska и WebM. Картинка без видео и неизвестный контейнер — `MEDIA_UNREADABLE`. Таймаут и ошибка запуска FFprobe остаются временными. Длительность больше 60 минут и длинная сторона больше 3840 — постоянные коды. Субтитры и data-потоки в результат не копируются.
4. Encode — тот же preliminary-профиль: один MP4, libx264, `yuv420p`, CRF 23, `veryfast`, maxrate 8 Мбит/с, bufsize 16 Мбит/с, предел 1920×1080 или 1080×1920, без upscale, FPS не выше 30 и не выше исходного, AAC 128 кбит/с только если аудио было, `+faststart`, metadata и главы исходника не копируются. HLS и второй rendition нет.
5. Кадр thumbnail и poster берётся из `rendition.mp4` примерно на 10% длительности и не выходит за границы. Для ролика короче 0,25 с берётся начало. Длинная сторона thumbnail остаётся 320, poster — 1280. Это внутри предела «до 480» и «до 1280» и в Accepted не переведено. Проверяются сигнатура WebP, размеры и разбор FFprobe.
6. Rendition до загрузки проверяется: MP4, H.264, `yuv420p`, размеры и FPS плана, длительность в пределах 1 секунды, fast start, AAC только если в источнике было аудио, без лишних потоков. Ненулевой код FFmpeg после успешного probe сам по себе постоянной порчей файла не считается.
7. Загрузка rendition идёт потоком с `Content-Length`. Изображения — небольшим буфером. После каждого `PutObject` — `HeadObject`. Затем короткая публикация, описанная ниже.

Постоянные коды те же: `MEDIA_UNREADABLE`, `MEDIA_DURATION_EXCEEDED`, `MEDIA_RESOLUTION_EXCEEDED`, `MEDIA_TOO_COMPLEX`. Временные: R2, PostgreSQL, диск, сбой скачивания, сбой процесса, timeout. Потеря lease и отмена — отдельные исходы. `attempts` растёт только в claim. Новая job для повтора не создаётся. Сырой stderr, SQL и текст SDK клиенту не отдаются.

## Очередь обработки

Код лежит в `src/modules/video-processing/queue/` и `worker/processing-worker.service.ts`. Схема Prisma и миграции не менялись. Используется существующая `VideoProcessingJob` и индексы `(run_after, id)` для `PENDING` и `lease_until` для `RUNNING`.

Обычный процесс без processor jobs не захватывает. Polling с выполнением задач есть только у тестового processor с `realPipeline: false` и только на изолированной базе. Пустого processor, который отмечает jobs успешными, нет.

### Worker identity

Каждый процесс получает `w` и UUID. Идентификатор пишется в `locked_by`, не содержит credentials и не восстанавливается после рестарта. Владение — это вместе `RUNNING`, свой `locked_by`, свой `fence` и ещё не истёкший `lease_until`.

### Claim

Один параметризованный оператор. CTE выбирает одну строку `PENDING`, у которой `run_after <= clock_timestamp()`, `attempts < max_attempts` и `permanent = false`, сортировка `run_after`, `id`, `FOR UPDATE SKIP LOCKED`. Тот же оператор ставит `RUNNING`, `locked_by`, `lease_until = clock_timestamp() + lease`, увеличивает `attempts` и `fence` на 1. Пользователя, комнату и видео этот оператор не блокирует. `findFirst` с отдельным update не используется. Время lease берётся у PostgreSQL.

### Порядок блокировок

1. Строка владельца.
2. Строка комнаты, только если меняются room или `room_videos`. Очередь их не пишет и комнату не блокирует.
3. Строка видео.
4. Строка upload session, если нужна. Очередь её не пишет.
5. Строка processing job.

Claim блокирует только job. Следующая запись открывает новую транзакцию, берёт пользователя, затем видео, затем job и заново читает lease и fence. Транзакция не держится на время FFmpeg, FFprobe, R2, ожидания retry или долгого счёта. `lock_timeout` внутри транзакции — 5 секунд.

### Lease и heartbeat

Начальные значения: lease 60 секунд, heartbeat 20 секунд. Heartbeat — один `UPDATE` `lease_until`, только если статус `RUNNING`, `locked_by` и `fence` совпали и `lease_until` ещё больше `clock_timestamp()`. `attempts` и `fence` не растут. Терминальная job в `RUNNING` не возвращается. Истёкшее владение не восстанавливается. Ноль обновлённых строк означает потерю владения: выполнение прекращается и активный processor получает abort. Ошибка PostgreSQL lease не продлевает. Следующий heartbeat ждёт окончания текущего. Локальный предел считается монотонным таймером от последнего успешного heartbeat и короче lease на запас. `Date.now()` с `lease_until` не сравнивается, поэтому сдвиг системных часов владение не продлевает. Этот таймер не заменяет финальную проверку PostgreSQL.

### Fencing

Каждый новый claim увеличивает `fence`. Heartbeat, retry, failure и cancellation проверяют `jobId`, `workerId`, `fence`, статус и действующий lease и смотрят число обновлённых строк. Старый worker не продлевает lease, не меняет статус и не затирает ошибку новой попытки.

### Retry

`attempts` растёт только при claim. Временная ошибка при оставшихся попытках возвращает ту же строку в `PENDING`, очищает `locked_by` и `lease_until`, ставит `run_after` с backoff и пишет `last_error_code`. `finished_at` пустой. Видео остаётся `PROCESSING`. Новая строка job не создаётся.

Preliminary backoff, не Accepted: 30 секунд после первой неудачной попытки, 120 после второй, дальше `120 * 4^(attempts-2)` с потолком 86 400 секунд, только если `maxAttempts` больше 3. До `run_after` job не захватывается.

Исчерпание `maxAttempts` для временной ошибки: job `FAILED`, `permanent` остаётся `false`, видео `FAILED`, если текущий статус это разрешает (`PROCESSING` или `UPLOADING`). `READY` и уже `FAILED` не переписываются.

Постоянные коды: `MEDIA_UNREADABLE`, `MEDIA_DURATION_EXCEEDED`, `MEDIA_RESOLUTION_EXCEEDED`, `MEDIA_TOO_COMPLEX`. Тогда job `FAILED`, `permanent = true`, `finished_at` задан, lease очищен, видео `FAILED` по тем же правилам. Неизвестный постоянный код записывается как временный `PROCESSING_TEMPORARY`, а не подменяется выдуманным медиакодом. Автоматический retry после `permanent = true` не выполняется.

`ORIGINAL` не удаляется, квота оригинала не освобождается, объекты R2 не удаляются.

### Recovery

Отдельный цикл читает небольшими пакетами `RUNNING` с `lease_until <= clock_timestamp()`, по индексу `lease_until, id`. Каждая строка обрабатывается в новой транзакции и после блокировок читается снова. Если heartbeat успел продлить lease, строка не меняется.

Если попытки остались: `PENDING`, lease и `locked_by` очищаются, `run_after = clock_timestamp()`, код `WORKER_LOST`. Если попытки исчерпаны: job `FAILED`, `permanent` остаётся `false`, видео `FAILED` по тем же правилам. `attempts` и `fence` recovery не увеличивает. Ошибка одной строки не крутит её в том же цикле: следующий проход ждёт интервал опроса.

### Cancellation

Пока job ещё принадлежит worker, отмена срабатывает, если видео мягко удалено (`VIDEO_DELETED`), модерация стала `PLAYBACK_BLOCKED` или владелец получил `disabled_at` (`USER_DISABLED`). Явная отмена processor без этих состояний пишет `PROCESSING_CANCELLED`. Приоритет: удаление, затем блокировка воспроизведения, затем отключённый владелец.

Job становится `CANCELLED`, `finished_at` задаётся, lease и `locked_by` очищаются, `permanent` не ставится, повторный claim не выполняется. `ORIGINAL` остаётся. Видео физически не удаляется.

`processing_status` видео при отмене не меняется. Accepted-правила не задают этот переход. Вопрос открыт: остаётся ли мягко удалённое видео в `PROCESSING`, пока нет отдельного решения.

### Polling

Один цикл, concurrency 1, без наложения. Пустая очередь ждёт `WORKER_POLL_INTERVAL_MS`. Ошибка PostgreSQL увеличивает паузу вдвое от интервала, не больше 30 секунд, и не крутит busy loop. Recovery идёт отдельным циклом с той же паузой. Без processor цикл не стартует. `realPipeline: true` стартует только если pipeline явно авторизован. Исходы `PUBLISHED`, `LOST` и `UNCERTAIN` очередь повторно не записывает: публикация уже сделана внутри processor, а потеря владения и неизвестный commit оставляют строку до recovery.

### Публикация результата

После трёх подтверждённых объектов processor открывает короткую транзакцию. Порядок блокировок: владелец, видео, job. R2 внутри транзакции не вызывается. Повторно читаются `RUNNING`, `locked_by`, `fence`, `lease_until > clock_timestamp()`, видео `PROCESSING`, отсутствие `deleted_at`, модерация не `PLAYBACK_BLOCKED` и пустой `disabled_at` владельца. Затем вставляются ровно `RENDITION`, `THUMBNAIL` и `POSTER`, job становится `SUCCEEDED`, видео — `READY`. Триггер `videos_processing_files_trg` не обходится. Ошибка любой вставки откатывает всю транзакцию.

Ключи попытки: `videos/{videoId}/renditions|thumbnails|posters/{jobId}/attempt-{n}.mp4|webp`. Metadata объекта: `pv-job`, `pv-attempt`, `pv-fence`. Совпадение размера без этой metadata публикацию не разрешает. Чужой fence не перезаписывается.

Если ответ commit неизвестен, объекты не удаляются и job сразу в `PENDING` не возвращается. Следующий проход читает фактические job и `video_files`. Уже опубликованная попытка не кодируется снова.

Очистка неуспешной попытки удаляет только точные ключи этой попытки, если `HeadObject` подтвердил metadata, ключа нет в `video_files` и результат commit не неизвестен. Оригинал не удаляется, квота оригинала не снимается. Глобального сканирования bucket нет. Объекты, которые эта немедленная очистка не удалила, подбирает отложенный sweeper из PV-VIDEO-008.4. Деструктивный проход sweeper выключен, пока отдельно не заданы `WORKER_ORPHAN_SWEEP=on` и `WORKER_ORPHAN_SWEEP_CONFIRM=pacificvido-orphan-sweep` на development pipeline.

Локальный контроль heartbeat считает монотонное время от последнего успешного ответа PostgreSQL и обрывает работу раньше, чем истечёт доверенное окно. Это не заменяет финальную проверку `clock_timestamp()`. Ошибка локальных часов владение не продлевает.

### Граница успешного завершения

`SUCCEEDED` и `READY` ставит только публикация выше, одной транзакцией и только с тремя производными. Фиктивных `VideoFile` нет. Тестовый processor без реального pipeline по-прежнему может вернуть только retry, permanent failure или cancel.

### ABORT_OBJECT_REMAINS

Не менялся: сессия `FAILED`, видео `FAILED`, `ORIGINAL` зарегистрирован, processing job нет, оригинал занимает квоту. Worker такие видео не ищет и jobs для них не создаёт. Retry Processing остаётся предложением, не Accepted, endpoint не добавлен.

## Отложенная очистка производных

`OrphanSweeperService` выводит ключи из строки job: попытки `1..attempts`, fence попытки равен её номеру, потому что claim увеличивает `attempts` и `fence` вместе и больше их никто не пишет. Если пара разъехалась или `attempts` больше 10, строка не трогается. Объект удаляется только когда одновременно: ключ построен фабрикой, metadata `pv-job`, `pv-attempt` и `pv-fence` совпали, ключа нет в `video_files`, job уже не `RUNNING`, lease не активен, для терминального статуса задан `finished_at`, и с этого момента прошёл grace (по умолчанию 2 часа, не меньше часа передачи PutObject). `RUNNING`, в том числе с истёкшим lease, не удаляется: истечение lease не доказывает, что R2 закончил запись, а неизвестный commit ещё может висеть на этой строке. Отсутствие объекта не запоминается. Следующий цикл, в том числе после рестарта процесса, проверяет те же ключи снова. Один проход читает страницы по 20 jobs, не больше 50 страниц, с курсором `id` после последней строки. Короткая страница возвращает курсор в начало, поэтому старые попытки не остаются за первой страницей навсегда. Если страница не сдвигается, проход останавливается. Проход не накладывается на себя и не держит блокировку PostgreSQL во время Head или Delete. Оригинал и квота оригиналов не меняются. Ошибка PostgreSQL или R2 оставляет объект. Схема не менялась.

По умолчанию sweeper не запускается. `WORKER_ORPHAN_SWEEP=on` без подтверждения или на production bucket процесс не стартует. `NODE_ENV=production` разрешает только разобрать флаг, и только когда staging подтверждён целиком и bucket — `pacificvido-dev-videos`. Само удаление при этом остаётся выключенным, пока флаги sweeper не заданы.

Отмена job по-прежнему не меняет `processing_status`. Предложение для отдельного согласования, этим этапом не включено: soft delete оставляет текущий статус, `USER_DISABLED` и `PLAYBACK_BLOCKED` переводят видео в `FAILED`, потеря lease при оставшихся попытках оставляет `PROCESSING`. Пока политика не согласована, зритель может видеть `PROCESSING` без активной job. `ABORT_OBJECT_REMAINS` и Retry Processing API не менялись.

Production pipeline не включается снятием development guards и не включается одним `NODE_ENV=production`. `PRODUCTION_PROCESSING_RELEASED` в исходниках остаётся `false`. Рабочий gate — `WORKER_PRODUCTION_RELEASE`, и обычный deploy его не задаёт. Полный набор флагов без этого token по-прежнему завершает старт до подключения к PostgreSQL. Инфраструктурный процесс с `NODE_ENV=production` и выключенным pipeline может слушать `/live`. Canary, preflight и аварийная остановка — в [production-video-rollout.md](production-video-rollout.md). Первая production-обработка не выполнялась.

`GET /live` — liveness, HTTP 200. `GET /ready` по-прежнему 503, пока `processingReady` ложен, то есть в инфраструктурном режиме всегда. Первый deployment healthcheck должен смотреть на `/live`, не на `/ready`. После включения локального или staging pipeline `/ready` становится 200 только вместе с FFmpeg, каталогом, свободным местом, `SELECT 1` и `HeadBucket` на bucket этого режима: `pacificvido-dev-videos` либо, для разрешённого production canary или general scope, `pacificvido-prod-videos`. Выключенная обработка не сообщает `processingReady`. Тело ответа по-прежнему только два флага. `/api/health` API не менялся.

Пошаговый запуск — в [railway-video-worker-deployment.md](railway-video-worker-deployment.md). `railway.json` API не менялся.

## Команды проверки

```text
npm test
npm run lint
npm run build
npm run worker:build
npx prisma validate
npm run test:integration:db
npm run test:e2e
npm run test:ffmpeg
```

После `worker:build` в контейнере, без PostgreSQL и R2:

```text
node dist/ffmpeg-runtime-verify.js
node dist/worker-shutdown-check.js
```

`node dist/database-ping.js` проверяет очередь: выключенная очередь печатает `postgres=not-requested` и завершается с кодом 0, не открывая соединение. Отказ guard — код 2, до подключения. Недоступная база — `postgres=unreachable` и код 1. URL не печатается.

Локальный прогон `ffmpeg-runtime-verify.js` на FFmpeg 9.1 не заменяет прогон на Railway FFmpeg 5.1.9. `worker-shutdown-check.js` на Windows завершается без сигнала и не является проверкой Linux SIGTERM.

`test:ffmpeg` opt-in и в `npm test` не входит. `npm run test:pipeline` тоже opt-in: нужен `INTEGRATION_DATABASE_CONFIRM=pacificvido-integration`, локальный `INTEGRATION_DATABASE_URL`, `PIPELINE_TEST_CONFIRM=pacificvido-pipeline` и `R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos`. Без флагов файл пропускается, и это не считается успешным прогоном. `npm run test:pipeline:scenarios` запускает семь сценариев и пишет `test-results/pipeline-scenarios.json` плюс отдельный `test-results/pipeline-scenario-NN.json`. Один процесс со всеми семью на этой машине обрывался примерно через 100 секунд, до `afterAll`. Такой обрыв не считается успехом. Подтверждённый запуск — один сценарий на процесс: `node scripts/run-pipeline-scenarios.mjs "<точное имя>"`. В каждом таком процессе vitest показывает 6 skipped: это остальные имена того же файла, отфильтрованные `-t`, а не пропуск из-за отсутствия флагов. Выбранный тест при этом passed. Ненулевой код, `No test files found` или отсутствие строки `Tests N passed` делают сценарий неуспешным. Integration и e2e ходят только в локальную PostgreSQL, чьё имя содержит `test`, через `INTEGRATION_DATABASE_URL`. `DATABASE_URL` приложения подстановкой не служит. `npm run worker:build` собирает `dist/worker.js`.

Прогон pipeline 2026-12-14, каждый сценарий отдельным вызовом `vitest -t`, потому что один процесс со всеми семью сценариями не уложился в лимит сессии и был прерван до `afterAll`. Прерванный процесс оставил объекты; следующий запуск удалил только префиксы `videos/{id}/` своих тестовых пользователей. После последнего сценария пользователей с суффиксом `@video-processing-pipeline.pacificvido.test` не осталось, `PENDING` jobs нет.

| Сценарий | Результат |
| --- | --- |
| Горизонтальное видео со звуком | passed, 40.38s с очисткой предыдущего прогона. Job `SUCCEEDED`, видео `READY`, четыре `VideoFile`, объекты R2, FFprobe H.264 и AAC, WebP, локальный каталог удалён |
| Вертикальное видео | passed, 27.09s. Высота rendition больше ширины, AAC есть |
| Без аудио | passed, 24.34s. В FFprobe скачанного rendition аудиодорожки нет |
| Повреждённый файл | passed, 16.30s. Видео `FAILED`, job `FAILED` `permanent`, код `MEDIA_UNREADABLE`, остался только `ORIGINAL` |
| Потеря lease | passed, 28.38s. Повторная попытка, ключ `attempt-{n}` не равен `attempt-1` |
| Ошибка загрузки poster | passed, 30.87s. Следующая попытка публикует свой ключ |
| Откат финальной транзакции | passed, 32.18s. После отката производных строк нет, следующая попытка публикует четыре файла |

Прогон PV-VIDEO-008.2, 2026-12-14, локальная PostgreSQL 18.7, имя базы содержит `test`:

| Команда | Результат |
| --- | --- |
| `npm test` | 88 files, 432 passed |
| `npm run lint` | passed |
| `npm run build` | passed |
| `npx prisma validate` | schema valid |
| `npm run test:integration:db` | 6 files, 64 passed, включая 19 тестов очереди |
| `npm run test:e2e` | 11 files, 84 passed |
| `npm run test:ffmpeg` | 11 passed |
| `npm run worker:build` | passed, `dist/worker.js` есть |

Пропущенных тестов в этих прогонах нет. Образ `Dockerfile.worker` не собирался. Linux `SIGTERM` не проверялся. Railway не подтверждался.

Прогон PV-VIDEO-008.3, 2026-12-14, та же локальная PostgreSQL 18.7. Production URL не использовался.

| Команда | Результат |
| --- | --- |
| `npm test` | 89 files, 445 passed |
| `npm run lint` | passed |
| `npm run build` | passed |
| `npx prisma validate` | schema valid |
| `npm run test:integration:db` | 7 files, 71 passed. Первый полный прогон уронил один уже существующий admin concurrency тест; отдельный повтор файла и следующий полный прогон прошли |
| `npm run test:e2e` | 11 files, 84 passed |
| `npm run test:ffmpeg` | 11 passed |
| `npm run worker:build` | passed, `dist/worker.js` есть |
| `npm run test:pipeline` | 7 сценариев passed отдельными вызовами, см. таблицу выше |

Пропущенных тестов в этих командах нет. `test:pipeline` без флагов в `npm test` не входит. API по-прежнему не импортирует `WorkerModule`. Схема и миграции не менялись. Production PostgreSQL, production R2 и Railway не менялись.

Прогон PV-VIDEO-008.4, 2026-12-15, локальная PostgreSQL 18.7 UTF-8 `pacificvido_pg18_foundation_test` на `127.0.0.1:55432` и bucket `pacificvido-dev-videos`. Production URL не использовался.

| Команда | Результат |
| --- | --- |
| `npm test` | 91 files, 468 passed |
| `npm run lint` | passed |
| `npm run build` | passed |
| `npm run worker:build` | passed |
| `npx prisma validate` | schema valid |
| `npm run test:integration:db` | 7 files, 71 passed |
| `npm run test:e2e` | 11 files, 84 passed |
| `npm run test:ffmpeg` | 11 passed |
| `npm run test:integration:r2` | 3 files, 8 passed. Один тест browser put skipped: `R2_BROWSER_PUT` не задан. Этот skip не засчитан как успех |
| Семь pipeline-сценариев | passed, каждый своим процессом. См. длительности ниже |
| Admin concurrency | файл `test/admin-concurrency.integration.ts` пять раз подряд, 7 passed каждый раз, и ещё раз внутри integration suite |

Два запуска всех семи сценариев одним процессом оборвались примерно на 100-й секунде. Их код выхода оболочки был 0, результата нет, и они не засчитаны. Подтверждённые длительности vitest:

| Сценарий | Результат |
| --- | --- |
| Горизонтальное видео со звуком | passed, 27.81s |
| Вертикальное видео | passed, 26.73s |
| Без аудио | passed, 28.46s |
| Повреждённый файл | passed, 16.50s |
| Потеря lease | passed, 28.17s |
| Ошибка загрузки производного | passed, 32.54s |
| Откат финальной транзакции | passed, 32.74s |


## PV-VIDEO-008.10 — явный general scope (подготовка к review)

Production по-прежнему требует все release/queue/pipeline/DB/Railway/R2 проверки. Scope `canary` ограничен UUID пользователя и видео и/или job (оба указаны — должны совпасть оба). `WORKER_PROCESSING_SCOPE=all` требует точного `WORKER_GENERAL_PROCESSING_CONFIRM=pacificvido-general-processing` и пустых/отсутствующих WORKER_CANARY_USER_ID, WORKER_CANARY_VIDEO_ID, WORKER_CANARY_JOB_ID. Не устанавливать до независимого QA и отдельного согласования release. Queue/pipeline off не подключают очередь.

В runtime есть три явных состояния: isolated (local/staging), canary, all. Production не использует isolated и не допускает отсутствующего scope. В all существующие claim/recovery SQL работают без фильтра пользователя; порядок, lease, heartbeat, fence, concurrency=1, обработка оригинала и проверка производных не меняются. В canary scope проверяется также при прямых вызовах guard, heartbeat, apply/recovery/publication. Preflight читает только агрегаты и при general scope разделяет due/future/unexpected pending jobs; RUNNING и unexpected являются stop criteria. `/live` не означает processing-ready, `/ready` требует валидного scope и доступных зависимостей. API upload gates, права, bucket privacy, original retention/quota и политика очистки не изменены. Runbook: [production-video-rollout.md](production-video-rollout.md). Production activation BLOCKED; не считать code review успешным E2E.
