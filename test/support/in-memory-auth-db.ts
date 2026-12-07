import { randomUUID } from 'node:crypto';
import { Prisma } from '../../src/generated/prisma/client.js';
import {
  commitRoomOverlay,
  createRoomDelegate,
  emptyRoomOverlay,
  type RoomDelegate,
  type RoomOverlay,
  type StoredRoom,
  type StoredRoomInvitation,
  type StoredRoomMember,
} from './in-memory-room-delegate.js';
import {
  createRoomInvitationDelegate,
  createRoomMemberDelegate,
  type RoomInvitationDelegate,
  type RoomMemberDelegate,
} from './in-memory-room-relations.js';

export interface StoredUser {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string;
  globalRole: string;
  emailVerifiedAt: Date | null;
  disabledAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface StoredToken {
  id: string;
  userId: string;
  tokenHash: string;
  tokenType: string;
  familyId: string | null;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

interface UserCreateData {
  email: string;
  displayName: string;
  passwordHash: string;
  globalRole: string;
  emailVerifiedAt?: Date | null;
  disabledAt?: Date | null;
}

interface UserUpdateData {
  emailVerifiedAt?: Date | null;
  disabledAt?: Date | null;
  passwordHash?: string;
  displayName?: string;
  globalRole?: string;
}

interface TokenCreateData {
  userId: string;
  tokenHash: string;
  tokenType: string;
  expiresAt: Date;
  usedAt?: Date | null;
  familyId?: string | null;
  revokedAt?: Date | null;
  createdAt?: Date;
}

interface TokenUpdateData {
  usedAt?: Date | null;
  revokedAt?: Date | null;
}

interface UserTextFilter {
  contains: string;
  mode?: 'insensitive' | 'default';
}

interface UserWhere {
  id?: string | { not: string } | { in: string[] };
  email?: string | UserTextFilter;
  displayName?: UserTextFilter;
  globalRole?: string;
  disabledAt?: null | { not: null };
  emailVerifiedAt?: null | { not: null };
  AND?: UserWhere[];
  OR?: UserWhere[];
}

interface TokenWhere {
  id?: string | { not: string };
  userId?: string;
  tokenHash?: string;
  tokenType?: string;
  familyId?: string | null;
  usedAt?: null;
  revokedAt?: null;
  createdAt?: { gt?: Date; gte?: Date };
  expiresAt?: { gt?: Date };
}

interface Overlay extends RoomOverlay {
  newUsers: StoredUser[];
  userUpdates: Map<string, StoredUser>;
  newTokens: StoredToken[];
  tokenUpdates: Map<string, StoredToken>;
}

export function userEmailConflict(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the fields: (`email`)',
    {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { modelName: 'User', target: ['email'] },
    },
  );
}

export function tokenHashConflict(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the fields: (`token_hash`)',
    {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { modelName: 'AuthToken', target: ['token_hash'] },
    },
  );
}

export function activeRefreshConflict(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed on the fields: (`family_id`)',
    {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: {
        modelName: 'AuthToken',
        target: 'auth_tokens_one_active_refresh_key',
      },
    },
  );
}

export class InMemoryAuthDatabase {
  readonly users: StoredUser[] = [];
  readonly tokens: StoredToken[] = [];
  readonly rooms: StoredRoom[] = [];
  readonly roomMembers: StoredRoomMember[] = [];
  readonly roomInvitations: StoredRoomInvitation[] = [];
  readonly lockKeys: string[] = [];
  roomWriteCount = 0;
  failNextRoomWrite = false;
  /** Next updateMany or deleteMany matches no row and does not write. */
  missNextRoomWrite = false;
  failNextInvitationWrite = false;
  failNextTokenInsert = false;
  failNextTokenUpdate = false;
  failNextTokenUpdateMany = false;
  failNextTokenWithHashConflict = false;
  failNextUserUpdate = false;
  private readonly reservedEmails = new Set<string>();
  private readonly lockTails = new Map<string, Promise<void>>();

  readonly client = {
    $connect: async (): Promise<void> => undefined,
    $disconnect: async (): Promise<void> => undefined,
    $queryRaw: async (): Promise<unknown[]> => [{ result: 1 }],
    $transaction: <T>(
      callback: (tx: InMemoryAuthTransaction) => Promise<T>,
    ): Promise<T> => this.transaction(callback),
    user: {
      findUnique: async (args: {
        where: UserWhere;
      }): Promise<StoredUser | null> => {
        const user = this.users.find((entry) => userMatches(entry, args.where));
        return user ? cloneUser(user) : null;
      },
      findMany: async (args: {
        where?: UserWhere;
        skip?: number;
        take?: number;
      }): Promise<StoredUser[]> => {
        const matched = this.users
          .filter((entry) => userMatches(entry, args.where))
          .sort(compareUsersDesc);
        const skip = args.skip ?? 0;
        const take = args.take ?? matched.length;
        return matched
          .slice(skip, skip + take)
          .map((entry) => cloneUser(entry));
      },
      count: async (args: { where?: UserWhere } = {}): Promise<number> =>
        this.users.filter((entry) => userMatches(entry, args.where)).length,
    },
    authToken: {
      findUnique: async (args: {
        where: { id?: string; tokenHash?: string };
      }): Promise<StoredToken | null> =>
        this.findToken(args.where, emptyOverlay()),
      findFirst: async (args: {
        where: TokenWhere;
      }): Promise<StoredToken | null> => {
        const token = this.tokens.find((entry) =>
          tokenMatches(entry, args.where),
        );
        return token ? cloneToken(token) : null;
      },
    },
    room: createRoomDelegate(this, null),
    roomMember: createRoomMemberDelegate(this, null),
    roomInvitation: createRoomInvitationDelegate(this, null),
  };

  private async transaction<T>(
    callback: (tx: InMemoryAuthTransaction) => Promise<T>,
  ): Promise<T> {
    const overlay = emptyOverlay();
    const heldLocks: Array<() => void> = [];
    const tx = this.createTransaction(overlay, heldLocks);

    try {
      const result = await callback(tx);
      this.commit(overlay);
      return result;
    } catch (error: unknown) {
      this.rollback(overlay);
      throw error;
    } finally {
      for (const release of heldLocks) {
        release();
      }
    }
  }

  private createTransaction(
    overlay: Overlay,
    heldLocks: Array<() => void>,
  ): InMemoryAuthTransaction {
    return {
      $queryRaw: async (query: unknown, ...values: unknown[]) => {
        const key = lockKeyFromQuery(query, values);
        if (key === undefined) {
          return [{ result: 1 }];
        }
        const release = await this.acquireLock(key);
        heldLocks.push(release);
        return [{ id: key }];
      },
      user: {
        findUnique: async (args: { where: UserWhere }) => {
          const user = this.visibleUsers(overlay).find((entry) =>
            userMatches(entry, args.where),
          );
          return user ? cloneUser(user) : null;
        },
        create: async (args: { data: UserCreateData }) => {
          if (this.emailTaken(args.data.email, overlay)) {
            throw userEmailConflict();
          }
          this.reservedEmails.add(args.data.email);
          const user: StoredUser = {
            id: randomUUID(),
            email: args.data.email,
            displayName: args.data.displayName,
            passwordHash: args.data.passwordHash,
            globalRole: args.data.globalRole,
            emailVerifiedAt: args.data.emailVerifiedAt ?? null,
            disabledAt: args.data.disabledAt ?? null,
          };
          overlay.newUsers.push(user);
          return { id: user.id };
        },
        count: async (args: { where?: UserWhere } = {}) =>
          this.visibleUsers(overlay).filter((entry) =>
            userMatches(entry, args.where),
          ).length,
        update: async (args: {
          where: { id: string };
          data: UserUpdateData;
        }) => {
          if (this.failNextUserUpdate) {
            this.failNextUserUpdate = false;
            throw new Error('user update failed');
          }
          const current = this.visibleUsers(overlay).find(
            (entry) => entry.id === args.where.id,
          );
          if (!current) {
            throw new Error('User was not found');
          }
          const next = applyUserUpdate(current, args.data);
          this.storeUser(overlay, next);
          return cloneUser(next);
        },
      },
      authToken: {
        findUnique: async (args: {
          where: { id?: string; tokenHash?: string };
        }) => this.findToken(args.where, overlay),
        findMany: async (args: { where: TokenWhere }) =>
          this.visibleTokens(overlay)
            .filter((token) => tokenMatches(token, args.where))
            .map((token) => cloneToken(token)),
        create: async (args: { data: TokenCreateData }) => {
          if (this.failNextTokenInsert) {
            this.failNextTokenInsert = false;
            throw new Error('token insert failed');
          }
          if (this.failNextTokenWithHashConflict) {
            this.failNextTokenWithHashConflict = false;
            throw tokenHashConflict();
          }
          if (this.tokenHashTaken(args.data.tokenHash, overlay)) {
            throw tokenHashConflict();
          }
          if (
            isActiveRefresh(args.data) &&
            this.activeRefreshTaken(args.data.familyId ?? null, overlay)
          ) {
            throw activeRefreshConflict();
          }
          const token: StoredToken = {
            id: randomUUID(),
            userId: args.data.userId,
            tokenHash: args.data.tokenHash,
            tokenType: args.data.tokenType,
            familyId: args.data.familyId ?? null,
            expiresAt: args.data.expiresAt,
            usedAt: args.data.usedAt ?? null,
            revokedAt: args.data.revokedAt ?? null,
            createdAt: args.data.createdAt ?? new Date(),
          };
          overlay.newTokens.push(token);
          return { id: token.id };
        },
        update: async (args: {
          where: { id: string };
          data: TokenUpdateData;
        }) => {
          if (this.failNextTokenUpdate) {
            this.failNextTokenUpdate = false;
            throw new Error('token update failed');
          }
          const current = this.visibleTokens(overlay).find(
            (entry) => entry.id === args.where.id,
          );
          if (!current) {
            throw new Error('Auth token was not found');
          }
          const next = applyTokenUpdate(current, args.data);
          this.storeToken(overlay, next);
          return cloneToken(next);
        },
        updateMany: async (args: {
          where: TokenWhere;
          data: TokenUpdateData;
        }) => {
          if (this.failNextTokenUpdateMany) {
            this.failNextTokenUpdateMany = false;
            throw new Error('token update failed');
          }
          let count = 0;
          for (const token of this.visibleTokens(overlay)) {
            if (!tokenMatches(token, args.where)) {
              continue;
            }
            this.storeToken(overlay, applyTokenUpdate(token, args.data));
            count += 1;
          }
          return { count };
        },
      },
      room: createRoomDelegate(this, overlay),
      roomMember: createRoomMemberDelegate(this, overlay),
      roomInvitation: createRoomInvitationDelegate(this, overlay),
    };
  }

  private findToken(where: TokenWhere, overlay: Overlay): StoredToken | null {
    const token = this.visibleTokens(overlay).find((entry) =>
      tokenMatches(entry, where),
    );
    return token ? cloneToken(token) : null;
  }

  private visibleUsers(overlay: Overlay): StoredUser[] {
    const byId = new Map<string, StoredUser>();
    for (const user of this.users) {
      byId.set(user.id, user);
    }
    for (const user of overlay.userUpdates.values()) {
      byId.set(user.id, user);
    }
    for (const user of overlay.newUsers) {
      byId.set(user.id, user);
    }
    return [...byId.values()];
  }

  private visibleTokens(overlay: Overlay): StoredToken[] {
    const byId = new Map<string, StoredToken>();
    for (const token of this.tokens) {
      byId.set(token.id, token);
    }
    for (const token of overlay.tokenUpdates.values()) {
      byId.set(token.id, token);
    }
    for (const token of overlay.newTokens) {
      byId.set(token.id, token);
    }
    return [...byId.values()];
  }

  private storeUser(overlay: Overlay, user: StoredUser): void {
    const createdIndex = overlay.newUsers.findIndex(
      (entry) => entry.id === user.id,
    );
    if (createdIndex >= 0) {
      overlay.newUsers[createdIndex] = user;
      return;
    }
    overlay.userUpdates.set(user.id, user);
  }

  private storeToken(overlay: Overlay, token: StoredToken): void {
    const createdIndex = overlay.newTokens.findIndex(
      (entry) => entry.id === token.id,
    );
    if (createdIndex >= 0) {
      overlay.newTokens[createdIndex] = token;
      return;
    }
    overlay.tokenUpdates.set(token.id, token);
  }

  private emailTaken(email: string, overlay: Overlay): boolean {
    return (
      this.reservedEmails.has(email) ||
      this.users.some((user) => user.email === email) ||
      overlay.newUsers.some((user) => user.email === email)
    );
  }

  private tokenHashTaken(tokenHash: string, overlay: Overlay): boolean {
    return this.visibleTokens(overlay).some(
      (token) => token.tokenHash === tokenHash,
    );
  }

  private activeRefreshTaken(
    familyId: string | null,
    overlay: Overlay,
  ): boolean {
    if (familyId === null) {
      return false;
    }
    return this.visibleTokens(overlay).some(
      (token) =>
        token.tokenType === 'REFRESH' &&
        token.familyId === familyId &&
        token.usedAt === null &&
        token.revokedAt === null,
    );
  }

  private commit(overlay: Overlay): void {
    this.users.push(...overlay.newUsers);
    for (const user of overlay.userUpdates.values()) {
      const index = this.users.findIndex((entry) => entry.id === user.id);
      if (index >= 0) {
        this.users[index] = user;
      }
    }
    this.tokens.push(...overlay.newTokens);
    for (const token of overlay.tokenUpdates.values()) {
      const index = this.tokens.findIndex((entry) => entry.id === token.id);
      if (index >= 0) {
        this.tokens[index] = token;
      }
    }
    commitRoomOverlay(this, overlay);
  }

  private rollback(overlay: Overlay): void {
    for (const user of overlay.newUsers) {
      this.reservedEmails.delete(user.email);
    }
  }

  // Process-local stand-in for PostgreSQL FOR UPDATE. It serializes callers
  // in this process only and does not prove row locking on a real database.
  private async acquireLock(key: string): Promise<() => void> {
    this.lockKeys.push(key);
    const previous = this.lockTails.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.lockTails.set(
      key,
      previous.then(
        () => gate,
        () => gate,
      ),
    );
    await previous;
    return release;
  }
}

interface InMemoryAuthTransaction {
  $queryRaw: (query: unknown, ...values: unknown[]) => Promise<unknown[]>;
  user: {
    findUnique: (args: { where: UserWhere }) => Promise<StoredUser | null>;
    count: (args?: { where?: UserWhere }) => Promise<number>;
    create: (args: { data: UserCreateData }) => Promise<{ id: string }>;
    update: (args: {
      where: { id: string };
      data: UserUpdateData;
    }) => Promise<StoredUser>;
  };
  authToken: {
    findUnique: (args: {
      where: { id?: string; tokenHash?: string };
    }) => Promise<StoredToken | null>;
    findMany: (args: { where: TokenWhere }) => Promise<StoredToken[]>;
    create: (args: { data: TokenCreateData }) => Promise<{ id: string }>;
    update: (args: {
      where: { id: string };
      data: TokenUpdateData;
    }) => Promise<StoredToken>;
    updateMany: (args: {
      where: TokenWhere;
      data: TokenUpdateData;
    }) => Promise<{ count: number }>;
  };
  room: RoomDelegate;
  roomMember: RoomMemberDelegate;
  roomInvitation: RoomInvitationDelegate;
}

function emptyOverlay(): Overlay {
  return {
    newUsers: [],
    userUpdates: new Map<string, StoredUser>(),
    newTokens: [],
    tokenUpdates: new Map<string, StoredToken>(),
    ...emptyRoomOverlay(),
  };
}

function cloneUser(user: StoredUser): StoredUser {
  const cloned: StoredUser = {
    ...user,
    emailVerifiedAt: cloneDate(user.emailVerifiedAt),
    disabledAt: cloneDate(user.disabledAt),
  };
  if (user.updatedAt !== undefined) {
    cloned.updatedAt = new Date(user.updatedAt.getTime());
  }
  if (user.createdAt !== undefined) {
    cloned.createdAt = new Date(user.createdAt.getTime());
  }
  return cloned;
}

function cloneToken(token: StoredToken): StoredToken {
  return {
    ...token,
    expiresAt: new Date(token.expiresAt.getTime()),
    usedAt: cloneDate(token.usedAt),
    revokedAt: cloneDate(token.revokedAt),
    createdAt: new Date(token.createdAt.getTime()),
  };
}

function cloneDate(value: Date | null): Date | null {
  return value === null ? null : new Date(value.getTime());
}

function applyUserUpdate(user: StoredUser, data: UserUpdateData): StoredUser {
  return {
    ...cloneUser(user),
    emailVerifiedAt:
      data.emailVerifiedAt === undefined
        ? cloneDate(user.emailVerifiedAt)
        : cloneDate(data.emailVerifiedAt),
    disabledAt:
      data.disabledAt === undefined
        ? cloneDate(user.disabledAt)
        : cloneDate(data.disabledAt),
    passwordHash:
      data.passwordHash === undefined ? user.passwordHash : data.passwordHash,
    displayName:
      data.displayName === undefined ? user.displayName : data.displayName,
    globalRole:
      data.globalRole === undefined ? user.globalRole : data.globalRole,
    updatedAt: new Date(),
  };
}

function applyTokenUpdate(
  token: StoredToken,
  data: TokenUpdateData,
): StoredToken {
  return {
    ...cloneToken(token),
    usedAt:
      data.usedAt === undefined
        ? cloneDate(token.usedAt)
        : cloneDate(data.usedAt),
    revokedAt:
      data.revokedAt === undefined
        ? cloneDate(token.revokedAt)
        : cloneDate(data.revokedAt),
  };
}

function isActiveRefresh(data: TokenCreateData): boolean {
  return (
    data.tokenType === 'REFRESH' &&
    (data.familyId ?? null) !== null &&
    (data.usedAt ?? null) === null &&
    (data.revokedAt ?? null) === null
  );
}

function userMatches(user: StoredUser, where: UserWhere | undefined): boolean {
  if (where === undefined) {
    return true;
  }
  if (
    where.AND !== undefined &&
    !where.AND.every((entry) => userMatches(user, entry))
  ) {
    return false;
  }
  if (
    where.OR !== undefined &&
    !where.OR.some((entry) => userMatches(user, entry))
  ) {
    return false;
  }
  if (!idMatches(user.id, where.id)) {
    return false;
  }
  if (!textMatches(user.email, where.email)) {
    return false;
  }
  if (
    where.displayName !== undefined &&
    !textMatches(user.displayName, where.displayName)
  ) {
    return false;
  }
  if (where.globalRole !== undefined && user.globalRole !== where.globalRole) {
    return false;
  }
  if (!nullableMatches(user.disabledAt, where.disabledAt)) {
    return false;
  }
  if (!nullableMatches(user.emailVerifiedAt, where.emailVerifiedAt)) {
    return false;
  }
  return true;
}

function idMatches(
  id: string,
  filter: string | { not: string } | { in: string[] } | undefined,
): boolean {
  if (filter === undefined) {
    return true;
  }
  if (typeof filter === 'string') {
    return id === filter;
  }
  if ('in' in filter) {
    return filter.in.includes(id);
  }
  return id !== filter.not;
}

function textMatches(
  value: string,
  filter: string | UserTextFilter | undefined,
): boolean {
  if (filter === undefined) {
    return true;
  }
  if (typeof filter === 'string') {
    return value === filter;
  }
  return value.toLowerCase().includes(filter.contains.toLowerCase());
}

function nullableMatches(
  value: Date | null,
  filter: null | { not: null } | undefined,
): boolean {
  if (filter === undefined) {
    return true;
  }
  if (filter === null) {
    return value === null;
  }
  return value !== null;
}

function compareUsersDesc(left: StoredUser, right: StoredUser): number {
  const created =
    (right.createdAt?.getTime() ?? 0) - (left.createdAt?.getTime() ?? 0);
  if (created !== 0) {
    return created;
  }
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? 1 : -1;
}

function tokenMatches(token: StoredToken, where: TokenWhere): boolean {
  if (typeof where.id === 'string' && token.id !== where.id) {
    return false;
  }
  const excludedId = excludedTokenId(where.id);
  if (excludedId !== undefined && token.id === excludedId) {
    return false;
  }
  if (where.userId !== undefined && token.userId !== where.userId) {
    return false;
  }
  if (where.tokenHash !== undefined && token.tokenHash !== where.tokenHash) {
    return false;
  }
  if (where.tokenType !== undefined && token.tokenType !== where.tokenType) {
    return false;
  }
  if (where.familyId !== undefined && token.familyId !== where.familyId) {
    return false;
  }
  if (where.usedAt === null && token.usedAt !== null) {
    return false;
  }
  if (where.revokedAt === null && token.revokedAt !== null) {
    return false;
  }
  if (
    where.createdAt?.gt !== undefined &&
    token.createdAt.getTime() <= where.createdAt.gt.getTime()
  ) {
    return false;
  }
  if (
    where.createdAt?.gte !== undefined &&
    token.createdAt.getTime() < where.createdAt.gte.getTime()
  ) {
    return false;
  }
  if (
    where.expiresAt?.gt !== undefined &&
    token.expiresAt.getTime() <= where.expiresAt.gt.getTime()
  ) {
    return false;
  }
  return true;
}

function excludedTokenId(
  value: string | { not: string } | undefined,
): string | undefined {
  if (typeof value === 'object' && value !== null && 'not' in value) {
    return value.not;
  }
  return undefined;
}

function lockKeyFromQuery(
  query: unknown,
  values: unknown[],
): string | undefined {
  const text = sqlText(query);
  const params = sqlValues(query, values);
  if (text.includes('lock:global_admin')) {
    return 'global-admin';
  }
  const parameter = params[0];
  if (typeof parameter !== 'string' || parameter.length === 0) {
    return undefined;
  }
  if (text.includes('lock:user')) {
    return `user:${parameter}`;
  }
  if (text.includes('lock:auth_token')) {
    return `token:${parameter}`;
  }
  if (text.includes('lock:room')) {
    return `room:${parameter}`;
  }
  if (text.includes('lock:invitation')) {
    const joined = params.filter((value) => typeof value === 'string').join(':');
    return joined.length > 0 ? `invitation:${joined}` : undefined;
  }
  return undefined;
}

function sqlText(query: unknown): string {
  if (Array.isArray(query)) {
    return query.join('');
  }
  if (isSqlObject(query)) {
    return query.strings.join('');
  }
  return '';
}

function sqlValues(query: unknown, values: unknown[]): unknown[] {
  if (isSqlObject(query)) {
    return query.values;
  }
  return values;
}

function isSqlObject(
  query: unknown,
): query is { strings: string[]; values: unknown[] } {
  if (typeof query !== 'object' || query === null) {
    return false;
  }
  if (!('strings' in query) || !('values' in query)) {
    return false;
  }
  const candidate = query as { strings: unknown; values: unknown };
  return Array.isArray(candidate.strings) && Array.isArray(candidate.values);
}
