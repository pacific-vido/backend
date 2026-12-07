# Участники и приглашения комнат

Маршруты управления участниками и приглашениями приватных комнат. Схема Prisma и миграции не менялись: используются `room_members` и `room_invitations`. Базовый CRUD комнаты описан в [rooms-api.md](rooms-api.md).

`OWNER` по-прежнему только `rooms.owner_id`. Строки `room_members` бывают `EDITOR` или `VIEWER`. `SUPER_ADMIN` без членства комнату не видит. Передачи владения нет.

Идентификатор комнаты в пути — `:id`, как у существующих маршрутов комнаты. `:userId` — id пользователя, не id строки членства.

## Матрица

| Действие | OWNER | EDITOR | VIEWER | нет доступа |
| --- | --- | --- | --- | --- |
| `GET /api/rooms/:id/members` | 200 | 200 | 200 | 404 |
| Сменить роль участника | 200 | 403 | 403 | 404 |
| Исключить участника | 204 | 403 | 403 | 404 |
| `POST /api/rooms/:id/leave` | 403 | 204 | 204 | 404 |
| Список приглашений | 200 | 403 | 403 | 404 |
| Создать приглашение | 201 | 403 | 403 | 404 |
| Отозвать приглашение | 204 | 403 | 403 | 404 |
| Принять приглашение | см. ниже | см. ниже | см. ниже | см. ниже |

Принятие не смотрит на текущую роль в этой комнате. Оно смотрит на токен, сессию и подтверждённый email. Владельца через этот маршрут пригласить нельзя.

404 для чужой комнаты совпадает с отсутствующей комнатой: `Room not found.` 403 используется, когда членство уже есть, но локальной роли недостаточно.

## Контракт для frontend

Даты — ISO 8601. У успешных ответов заголовок `Cache-Control: no-store`.

```typescript
type RoomRole = 'OWNER' | 'EDITOR' | 'VIEWER';
type InvitableRoomRole = 'EDITOR' | 'VIEWER';

interface RoomMemberResponse {
  userId: string;
  displayName: string;
  role: RoomRole;
  joinedAt: string;
}

interface RoomMemberListResponse {
  items: RoomMemberResponse[];
}

interface UpdateMemberRoleRequest {
  role: InvitableRoomRole;
}

interface RoomInvitationResponse {
  id: string;
  email: string;
  grantedRole: InvitableRoomRole;
  status: 'PENDING';
  expiresAt: string;
  createdAt: string;
}

interface RoomInvitationListResponse {
  items: RoomInvitationResponse[];
}

interface CreateInvitationRequest {
  email: string;
  role: InvitableRoomRole;
}

interface AcceptInvitationRequest {
  token: string;
}
```

Список участников не содержит email, `globalRole`, `disabledAt`, хеш пароля и ключи хранилища. Владелец идёт первым, `joinedAt` у него — `createdAt` комнаты. Сырого токена и `tokenHash` нет ни в создании, ни в списке приглашений.

Ссылка в письме: `{FRONTEND_URL}/invitations/accept?token={token}`. Токен — секрет на 32 байта в base64url. Срок — 7 дней. Принятие: `POST /api/rooms/invitations/accept` с этим `token` и access token пользователя, чей подтверждённый email совпадает с приглашением.

`AcceptInvitationRequest` возвращает существующий `RoomResponse` с актуальным `myRole`. После успеха комната есть в `GET /api/rooms?scope=shared`. После выхода или исключения её там нет. `scope=all` и `scope=owned` не меняются.

## Маршруты

Все пути ниже префикса `/api`. Без живой сессии — 401. Заблокированный аккаунт — 401.

### `GET /api/rooms/:id/members`

200 и `RoomMemberListResponse` для `OWNER`, `EDITOR` и `VIEWER`.

### `PATCH /api/rooms/:id/members/:userId`

Только `OWNER`. Тело — `{ "role": "EDITOR" }` или `{ "role": "VIEWER" }`. Та же роль не переписывает строку. 200 и `RoomMemberResponse`.

Роль `OWNER` — 400. Свой user id владельца — 403 `The room owner role cannot be changed.` Нет такого участника — 404 `Room member not found.`

### `DELETE /api/rooms/:id/members/:userId`

Только `OWNER`. 204. Удаляется строка `room_members`. Приглашения этого email в этой комнате со статусом `PENDING` или `ACCEPTED` становятся `REVOKED`. Старый токен доступ не возвращает.

Исключить владельца нельзя: 403 `The room owner cannot be removed.`

### `POST /api/rooms/:id/leave`

`EDITOR` и `VIEWER`. 204. Эффект для этого пользователя тот же, что у исключения: членство удалено, его приглашения этой комнаты отозваны. Владелец получает 403 `The room owner cannot leave the room.`

### `GET /api/rooms/:id/invitations`

Только `OWNER`. Активные приглашения: `PENDING` и `expiresAt` в будущем. Токен не возвращается.

### `POST /api/rooms/:id/invitations`

Только `OWNER`. 201 и `RoomInvitationResponse` без токена. Email нормализуется так же, как при регистрации. Незарегистрированный адрес допустим.

Нельзя пригласить email владельца: 409 `The room owner cannot be invited.` Нельзя пригласить текущего участника: 409 `This person is already a member of the room.` Второе активное приглашение на тот же email: 409 `An active invitation already exists for this email.`

Письмо уходит после commit. Если провайдер его не принял, строка отзывается и ответ — 503 `Invitation email could not be sent.` 201 в этом случае нет.

На создание — не больше 20 запросов в час на id пользователя в памяти процесса. 429 `Too many invitation requests. Please try again later.` Это не общий лимит между репликами.

### `DELETE /api/rooms/:id/invitations/:invitationId`

Только `OWNER`. 204 для `PENDING`, у которого срок ещё не вышел. Уже принятое, отозванное или чужой комнаты — 404 `Invitation not found.` Просроченное `PENDING` помечается `EXPIRED` и тоже отвечает 404.

### `POST /api/rooms/invitations/accept`

Тело — `{ "token" }`. 200 и `RoomResponse`.

Один ответ для плохого, чужого, отозванного, уже принятого и просроченного токена, а также для неподтверждённого email: 400 `Invitation is invalid or has expired.` Неподтверждённый и чужой email токен не сжигают. Просроченное `PENDING` становится `EXPIRED`. Повторное принятие вторую строку членства не создаёт.

Принятие и вставка членства — одна транзакция. Если членство уже есть, роль не повышается, приглашение всё равно становится `ACCEPTED`.

## Жизненный цикл приглашения

1. `PENDING` — создано, срок в будущем, токен ещё не использован.
2. `ACCEPTED` — пользователь с тем же подтверждённым email принял его, членство создано или уже было.
3. `REVOKED` — владелец отозвал непринятое приглашение, либо участник вышел или был исключён. Принятое приглашение при исключении тоже становится `REVOKED`, но `accepted_at` сохраняется.
4. `EXPIRED` — срок вышел. Новое приглашение на тот же email после этого можно создать.

Два параллельных принятия одного токена оставляют одну строку членства. Принятие и отзыв одновременно заканчиваются одним исходом: либо членство и `ACCEPTED`, либо нет членства и `REVOKED`.

## Проверки

```powershell
npm test
npm run test:e2e
npm run lint
npm run build
```

PostgreSQL, включая триггеры и конкурентные принятия:

```powershell
$env:INTEGRATION_DATABASE_URL = "postgresql://USER:PASSWORD@127.0.0.1:5432/pacificvido_test"
$env:INTEGRATION_DATABASE_CONFIRM = "pacificvido-integration"
npm run test:integration:db
```

Без этих переменных набор пропускается. Пропуск — это не выполненный прогон PostgreSQL. Автоматические тесты используют `EMAIL_PROVIDER=log` или подставной отправитель и не отправляют письма наружу.

## Ручная проверка

1. Войти как пользователь A, создать комнату.
2. `POST /api/rooms/:id/invitations` с email пользователя B и `role: "EDITOR"`.
3. Открыть ссылку из письма на frontend или вызвать `POST /api/rooms/invitations/accept` от имени B.
4. `GET /api/rooms?scope=shared` от B содержит комнату. `PATCH` и `DELETE` комнаты от B — 403.
5. A меняет роль B на `VIEWER`, затем удаляет B.
6. `GET /api/rooms/:id` от B — 404, комната пропала из `scope=shared`.

## Ограничения

Нет передачи владения, видео, плейлистов, публичных комнат и изменения frontend. Схема базы не менялась.
