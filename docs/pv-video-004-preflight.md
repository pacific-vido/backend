# PV-VIDEO-004 — Infrastructure Preflight

Дата проверки: 2026-12-10. Development bucket: `pacificvido-dev-videos`. Production bucket, production API и production Railway Service не вызывались.

Итоговый статус: **READY WITH LIMITATIONS**.

- R2 Ready: **READY WITH LIMITATIONS**
- Railway Ready: **BLOCKED**
- Overall Ready: **READY WITH LIMITATIONS**

Это отчёт проверки. Он не разрешает PV-VIDEO-005, миграцию Prisma, deploy и создание Railway Worker.

## 1. Executive Summary

Development R2 принимает browser multipart с частью 16 MiB. Подпись включает `Content-Length`. Браузер на `http://localhost:3001` получил HTTP 200 и прочитал ETag. Части другого размера в сессию не попали. `CompleteMultipartUpload` и `HeadObject` сошлись на размере 17 825 792 байта: 16 MiB плюс последняя часть 1 MiB.

Потерянный ответ complete смоделирован: транспорт увидел HTTP 200, вызывающий код тело ответа не получил, `HeadObject` подтвердил объект. Повторный complete вернул `NoSuchUpload`, объект остался.

`UploadId` из `CreateMultipartUpload` и из `ListMultipartUploads` различается побайтно. Оба значения рабочие: `ListParts`, `AbortMultipartUpload` и `CompleteMultipartUpload` принимают каждое. Сохранять нужно точную строку из ответа создания. Сравнивать её со списком через равенство строк нельзя.

Ресурсы Railway не прочитаны: панель потребовала вход, локальной сессии Railway нет. FFmpeg с libx264, AAC, WebP и FFprobe на машине нет, профиль не прогонялся. Локальный расчёт диска не является замером Railway. Worker не создавался.

## 2. Результаты проверок

### A. Multipart 16 MiB

Объект создавался под уникальным префиксом `preflight/0042b-<uuid>/` в `pacificvido-dev-videos`. Presigned URL подписывались на сервере сценария. Клиентский запрос выбрать длину получил HTTP 403, URL при этом не выдавался.

| Шаг | Результат |
| --- | --- |
| `CreateMultipartUpload` | HTTP 200 |
| Подпись части 1 | `Content-Length` 16 777 216, подписанные заголовки `content-length` и `host` |
| Browser PUT части 1 | HTTP 200, 16 777 216 байт, 32 750 мс |
| ETag в браузере | читается, совпадает с `ListParts` |
| `ListParts` | часть 1, размер 16 777 216 |
| Часть меньше подписанной | браузер: `TypeError: Failed to fetch`; отдельный клиент: HTTP 403 `SignatureDoesNotMatch` |
| Часть больше подписанной | браузер: `TypeError: Failed to fetch`; отдельный клиент: HTTP 403, в одном прогоне также `ECONNRESET` |
| Неверные части | `ListParts` их не содержит |
| Последняя часть | сервер подписал 1 048 576 байт; browser PUT HTTP 200; ETag совпал с `ListParts` |
| `CompleteMultipartUpload` | HTTP 200 по ETag из `ListParts` |
| `HeadObject` | HTTP 200, `Content-Length` 17 825 792 |

Ответ HTTP 403 на PUT с неверной длиной не содержит `Access-Control-Allow-Origin`. Браузер поэтому показывает `Failed to fetch` и не читает код R2. Принятые части определяет `ListParts`.

Первый проход браузера тоже загрузил часть 16 MiB за 14 079 мс с читаемым ETag, но оборвался до complete. Завершённый объект получен вторым проходом. Playwright в проекте не установлен; загрузка выполнена Chromium в браузере IDE. Origin страницы — `http://localhost:3001`. `http://127.0.0.1:3001` в CORS по-прежнему не разрешён.

Размер части задаёт подписывающая сторона. Запрос страницы подписать выбранную ею длину отклонён с HTTP 403, URL не выдавался. В подписи есть `content-length`. Тело короче или длиннее подписанного размера R2 не сохраняет: отдельный клиент получил HTTP 403 `SignatureDoesNotMatch` на части 16 MiB − 1024 байта и HTTP 403 на части 16 MiB + 1024 байта. `ListParts` этих частей не содержит. Успешный browser PUT отправил ровно подписанные 16 777 216 байт.

### B. CompleteMultipartUpload recovery

Отдельный объект, части 5 242 880 и 262 144 байта, ожидаемый размер 5 505 024.

Смоделированная потеря: штатный транспорт SDK получил HTTP 200 на `CompleteMultipartUpload`, тело ответа уничтожено до разбора, вызывающий код получил ошибку доставки. После этого:

| Наблюдение | Результат |
| --- | --- |
| `HeadObject` | HTTP 200, размер 5 505 024 |
| `ListMultipartUploads` | upload отсутствует |
| `ListParts` | `NoSuchUpload` |
| Повторный complete | HTTP 404 `NoSuchUpload`, объект на месте |
| `AbortMultipartUpload` сохранённым id | HTTP 204, объект на месте, размер прежний |
| `AbortMultipartUpload` неизвестным id | HTTP 404 `NoSuchUpload` |

До complete состояние было другим: `HeadObject` 404, upload есть в списке, `ListParts` возвращает части. Пустая сессия сразу после создания выглядит так же, только частей ещё нет.

Как будущий backend отличает исходы:

| Наблюдение R2 | Состояние | Безопасное действие |
| --- | --- | --- |
| `HeadObject` 404, upload в списке, `ListParts` успешен | multipart ещё не завершён | повторить complete |
| `HeadObject` 200 и размер равен ожидаемому, upload в списке отсутствует, `ListParts` даёт `NoSuchUpload` | complete прошёл, даже если клиент не разобрал ответ | записать успех; `NoSuchUpload` на повторе complete не считать отказом |
| `HeadObject` 404, upload отсутствует, `ListParts` даёт `NoSuchUpload` | объекта нет | успех не записывать; для уникального ключа можно открыть новую сессию |
| `HeadObject` недоступен, таймаут или размер не равен ожидаемому | результат неопределён | объект не удалять, наблюдение повторить |

`HeadObject` 404 вместе с отсутствием upload одинаково выглядит для ещё не созданного ключа, abort и complete, который объект не создал. Различает их строка сессии, а не один ответ R2. `AbortMultipartUpload` после успешного complete вернул 204 и объект не удалил, поэтому статус abort не доказывает удаление. Доказательство — `HeadObject`.

Ранняя попытка оборвать соединение самодельным HTTP-запросом получила HTTP 403 и объект не создала: запрос был некорректным. Эта попытка потерей успешного ответа не считается. Рабочая модель — отброшенное тело уже успешного ответа SDK.

### C. UploadId

Сравнение сырого XML и значения SDK:

| Факт | Результат |
| --- | --- |
| Длина обоих значений | 343 символа |
| SDK и текст `<UploadId>` в том же ответе | совпадают и для create, и для list |
| XML entities, пробелы, percent-encoding, `+` и `/` | не объясняют различие |
| Строки create и list | не равны; Hamming 326 из 343 |
| Base64url-декодирование | оба дают 257 байт; байты не равны, Hamming 254 из 257 |
| `ListParts` созданным id | HTTP 200 |
| `ListParts` id из списка | HTTP 200 |
| `AbortMultipartUpload` id из списка | HTTP 204, после этого созданный id получает `NoSuchUpload` |
| `CompleteMultipartUpload` id из списка | HTTP 200, `HeadObject` подтвердил 65 536 байт |

Это поведение R2: список возвращает другую строку того же upload. SDK её не портит, потому что разобранное значение совпадает с XML этого ответа. Для интеграции безопасно хранить точную строку `CreateMultipartUpload` и передавать её в `ListParts`, `CompleteMultipartUpload` и `AbortMultipartUpload`. Строка из `ListMultipartUploads` тоже выполняет эти операции, но равенством с сохранённым id не является. Несколько незавершённых upload на один ключ по строке id не различать. Сверка списка идёт по ключу объекта.

### D. Railway

Панель `https://railway.com/dashboard` открыта только для чтения. Показан экран входа. CLI Railway не установлен, каталога локальной сессии нет. Метрики проекта, тариф, CPU, RAM, временный диск и наличие Volume не прочитаны. Вывода о ресурсах будущего Worker по настройкам API нет: сам API в этой проверке не измерялся. Отдельная development-среда Railway не обнаружена. Это ограничение проверки.

`railway.json` по-прежнему задаёт Railpack, `npm run build` и `npm run start:prod`. Это конфигурация репозитория, а не замер сервиса.

### E. FFmpeg и FFprobe

В `PATH` нет `ffmpeg` и `ffprobe`. Docker и пакет winget `ffmpeg` отсутствуют. Единственный найденный бинарь — сборка Playwright `n7.0.1-playwright-build-1013`. Она собрана с `--disable-everything` и умеет узкий набор MJPEG/WebM/PNG. В ней нет libx264, AAC, WebP, контейнера MP4 и FFprobe.

Профиль MP4 / H.264 / AAC / CRF 23 / `veryfast` / 8 Mbps / 1080p / 30 fps / Fast Start / WebP на этой машине не запускался. Ограничение длинной стороны 3840 пикселей тоже не исполнялось. Устанавливать FFmpeg было запрещено.

Локально подтверждено только отсутствие пригодного FFmpeg. На Railway FFmpeg не проверялся. Локального успешного transcode нет, и он в любом случае не был бы integration test Railway.

### F. Временный диск

Расчёт для одной обработки за раз. Выходной MP4 закладывается как 1,5 размера оригинала: меньший результат не предполагается, повторное кодирование может вырасти. `+faststart` закладывается как ещё одна копия выхода. Thumbnail и poster — 8 MiB. Отдельный запас 0,5 оригинала остаётся на неудачный временный файл до очистки. Следующая обработка начинается после удаления каталога job.

| Оригинал | Пик расчёта | Рекомендуемый временный диск |
| --- | --- | --- |
| 100 MiB | 458 MiB | 1 GiB |
| 500 MiB | 2 258 MiB | 3 GiB |
| 1 GiB | 4 616 MiB | 5 GiB |
| 2 GiB | 9 224 MiB | 10 GiB |

Минимальный рекомендуемый объём одного Worker при начальном пределе оригинала 2 GiB — **10 GiB** временного диска и одна тяжёлая job на процесс. Нижняя граница без запаса на рост выхода — три размера оригинала, то есть 6 GiB на файл 2 GiB, если выход равен оригиналу и faststart держит вторую копию. Это арифметика, не измеренный диск Railway. Параллельная обработка умножает пик на число одновременных job; для первого Worker она не рекомендуется.

### G. Требования будущего Worker

Эти правила нужны реализации. На Railway они не исполнялись.

- Остановка сервиса дожидается текущей job либо помечает её lease истёкшим и не публикует `READY` со старым fence.
- Heartbeat продлевает `lease_until` только своим fence и не увеличивает число попыток.
- Истёкший lease возвращает job в очередь. Повторный захват идёт через `SKIP LOCKED`.
- Устаревший fence не загружает производные поверх успешного результата и не ставит `READY`.
- Каталог job удаляется в `finally`, в том числе после ошибки и после сигнала остановки.
- После рестарта Worker не продолжает процесс FFmpeg в памяти. Он заново берёт job, чей lease истёк, и сверяет уже лежащие в R2 производные через `HeadObject`.
- Неопределённый результат загрузки в R2 объект не удаляет.

## 3. Риски

| Риск | Влияние | Состояние |
| --- | --- | --- |
| Сравнение `UploadId` строкой со списком | чужой или свой upload не узнается, повторный abort/complete уйдёт не туда | открыт для реализации; обход проверен: хранить id создания |
| Браузер не видит код ошибки PUT | UI не отличит подпись, сеть и отказ R2 | открыт; сверка через `ListParts` |
| `Abort` после complete возвращает 204 и оставляет объект | sweeper может решить, что upload снят, и пропустить объект | открыт для реализации; решение — `HeadObject` |
| Ресурсы Railway неизвестны | 2 GiB, 60 минут и профиль CRF могут не поместиться | блокер Worker |
| Пригодный FFmpeg отсутствует локально и не проверен на Railway | pipeline обработки не подтверждён | блокер Worker |
| Ответ 403 R2 без CORS | повторная загрузка части должна опираться на сервер, а не на текст браузера | учтено в контракте `ListParts` |
| Lifecycle брошенных multipart на development bucket | незавершённый upload без сохранённого id остаётся в bucket | не проверялся |

## 4. Рекомендованные параметры Worker

Пока нет замера Railway, это стартовые значения, не измеренные лимиты production.

| Параметр | Значение |
| --- | --- |
| Параллельность | 1 тяжёлая job на процесс |
| Размер части | 16 MiB, задаёт сервер; на development R2 подпись и браузерная загрузка проверены |
| TTL подписи части | 15 минут |
| TTL сессии | 24 часа |
| Heartbeat | чаще lease |
| Lease | несколько минут |
| Повторы | не больше 3 на восстановимую ошибку |
| Видео | MP4, H.264, CRF 23, preset `veryfast`, maxrate 8 Mbps, bufsize 16M, не выше 1080p и 30 fps, без upscale |
| Аудио | AAC 128 кбит/с только если FFprobe нашёл дорожку |
| Fast Start | `+faststart` |
| Превью | WebP thumbnail и poster |
| Длинная сторона исходника | больше 3840 пикселей — permanent error, без декодирования |
| Временный диск | 10 GiB на Worker при пределе оригинала 2 GiB |
| Публикация `READY` | только после `HeadObject` на rendition, thumbnail и poster и при актуальном fence |

CPU, RAM и таймаут остановки остаются неизвестными. Числа 2 GiB, 20 GiB и 60 минут по-прежнему initial defaults.

## 5. Очистка

Удалялись только объекты и multipart upload собственных префиксов `preflight/0042-<uuid>/`, `preflight/0042b-<uuid>/` и `preflight/0042c-<uuid>/`. Чужие ключи не перечислялись для удаления, массовой очистки bucket не было.

| Прогон | Объекты после очистки | Незавершённые upload после очистки |
| --- | --- | --- |
| Первый проход 16 MiB и recovery | 0 | 0 |
| Повтор с complete и разбором UploadId | 0 | 0 |
| Подтверждение большой части и complete по id из списка | 0 | 0 |

Объект recovery удалялся после записи `HeadObject`, повторного complete и abort. До окончания этой сверки он не удалялся.

## 6. Нерешённые вопросы

- Тариф, CPU, RAM, временный диск, Volume и метрики текущего Railway Project.
- Есть ли отдельная development-среда Railway.
- Поведение FFmpeg и FFprobe на Worker, включая файл у предела размера и нехватку диска.
- Фактический таймаут остановки Railway Service.
- Локальный прогон профиля и отказ на длинной стороне 3840 пикселей.
- Lifecycle development bucket для multipart без сохранённого id.
- Стабильность двух форм `UploadId` между версиями R2. На этой проверке обе формы работали, причина различия на стороне R2 не документирована ответом API.

## 7. Статус PV-VIDEO-004

| Проверка | Статус | Доказательство |
| --- | --- | --- |
| Multipart 16 MiB | PASS | Create, browser PUT 16 777 216, last part, complete HTTP 200, HeadObject 17 825 792 |
| Content-Length 16 MiB | PASS | Заголовок в подписи; чужая длина даёт 403 и не появляется в `ListParts` |
| Browser PUT | PASS | Chromium, `http://localhost:3001`, HTTP 200 за 32 750 мс |
| Browser ETag | PASS | ETag прочитан JavaScript и совпал с `ListParts` |
| Complete recovery | PASS | HTTP 200 на транспорте, тело отброшено, HeadObject 5 505 024, повтор `NoSuchUpload` |
| UploadId compatibility | PASS | Строки различаются; create, list и raw XML согласованы внутри своего ответа; list id завершает upload |
| Railway resources | UNKNOWN | Панель без входа, локальной сессии нет, метрики не читались |
| FFmpeg local | FAIL | Пригодного FFmpeg/FFprobe нет; профиль не запускался |
| FFmpeg Railway | UNKNOWN | На Railway Service команды не выполнялись |
| Disk capacity | UNKNOWN | Есть расчёт 10 GiB, нет замера диска |
| Worker recovery | UNKNOWN | Требования описаны, Worker не создавался и не перезапускался |
| Test cleanup | PASS | В трёх собственных префиксах 0 объектов и 0 незавершённых upload |

## 8. Production

Не вызывались production API `https://backend-production-3d3f2c30.up.railway.app`, production bucket `pacificvido-prod-videos` и production credentials. Deploy не выполнялся. Railway Service и его конфигурация не менялись. FFmpeg на Railway не запускался.

## 9. Что не изменялось

Не изменялись TypeScript и JavaScript проекта, Prisma schema, миграции, `package.json`, зависимости, CORS, конфигурация Cloudflare и конфигурация Railway. Commit не создавался. Скрипты проверки лежали вне репозитория и в отчёт секреты, presigned URL и значения `UploadId` не записывались.
