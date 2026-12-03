import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AuthTokenType, Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { lockUserRow } from '../../../database/locks/user-lock.js';
import { isUuid } from '../auth-ids.js';
import { toGlobalRole, type AuthenticatedUser } from '../authenticated-user.js';
import { REFRESH_TOKEN_BYTES, REFRESH_TTL_MS } from '../session.constants.js';

const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface IssuedRefreshSession {
  rawToken: string;
  familyId: string;
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  globalRole: string;
  emailVerifiedAt: Date | null;
  disabledAt: Date | null;
}

export type RefreshRotation =
  | {
      status: 'rotated';
      rawToken: string;
      familyId: string;
      user: SessionUser;
    }
  | { status: 'rejected' };

interface RefreshSecret {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function isRefreshTokenFormat(rawToken: string): boolean {
  if (!REFRESH_TOKEN_PATTERN.test(rawToken)) {
    return false;
  }
  return Buffer.from(rawToken, 'base64url').length === REFRESH_TOKEN_BYTES;
}

@Injectable()
export class RefreshSessionService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    userId: string,
    now: Date,
  ): Promise<IssuedRefreshSession | undefined> {
    const familyId = randomUUID();
    const issued = issueRefreshSecret(now);
    const stored = await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, userId);
      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user || user.disabledAt !== null || user.emailVerifiedAt === null) {
        return false;
      }
      await tx.authToken.create({
        data: {
          userId: user.id,
          tokenHash: issued.tokenHash,
          tokenType: AuthTokenType.REFRESH,
          familyId,
          expiresAt: issued.expiresAt,
          usedAt: null,
          revokedAt: null,
          createdAt: now,
        },
      });
      return true;
    });
    if (!stored) {
      return undefined;
    }
    return { rawToken: issued.rawToken, familyId };
  }

  /**
   * Rotates a refresh token, or records a reuse/disabled revocation and returns
   * `rejected`. The rejection is a normal return so those writes commit before
   * the caller responds with HTTP 401.
   */
  async rotate(
    rawToken: string | undefined,
    now: Date,
  ): Promise<RefreshRotation> {
    if (rawToken === undefined || !isRefreshTokenFormat(rawToken)) {
      return { status: 'rejected' };
    }
    const tokenHash = hashRefreshToken(rawToken);
    const located = await this.prisma.authToken.findUnique({
      where: { tokenHash },
    });
    if (
      !located ||
      located.tokenType !== AuthTokenType.REFRESH ||
      located.familyId === null
    ) {
      return { status: 'rejected' };
    }
    return this.prisma.$transaction(async (tx): Promise<RefreshRotation> => {
      await lockUserRow(tx, located.userId);
      await lockRefreshToken(tx, tokenHash);
      const token = await tx.authToken.findUnique({ where: { tokenHash } });
      if (
        !token ||
        token.tokenType !== AuthTokenType.REFRESH ||
        token.familyId === null
      ) {
        return { status: 'rejected' };
      }

      const user = await tx.user.findUnique({ where: { id: token.userId } });
      if (!user) {
        return { status: 'rejected' };
      }
      if (user.disabledAt !== null) {
        await revokeOpenRefreshTokens(tx, { userId: user.id }, now);
        return { status: 'rejected' };
      }
      if (
        token.revokedAt !== null ||
        token.expiresAt.getTime() <= now.getTime()
      ) {
        return { status: 'rejected' };
      }
      if (token.usedAt !== null) {
        await revokeOpenRefreshTokens(tx, { familyId: token.familyId }, now);
        return { status: 'rejected' };
      }

      await tx.authToken.update({
        where: { id: token.id },
        data: { usedAt: now },
      });
      const next = issueRefreshSecret(now);
      await tx.authToken.create({
        data: {
          userId: user.id,
          tokenHash: next.tokenHash,
          tokenType: AuthTokenType.REFRESH,
          familyId: token.familyId,
          expiresAt: next.expiresAt,
          usedAt: null,
          revokedAt: null,
          createdAt: now,
        },
      });
      return {
        status: 'rotated',
        rawToken: next.rawToken,
        familyId: token.familyId,
        user: toSessionUser(user),
      };
    });
  }

  async revokePresented(
    rawToken: string | undefined,
    now: Date,
  ): Promise<void> {
    if (rawToken === undefined || !isRefreshTokenFormat(rawToken)) {
      return;
    }
    const tokenHash = hashRefreshToken(rawToken);
    const located = await this.prisma.authToken.findUnique({
      where: { tokenHash },
    });
    if (
      !located ||
      located.tokenType !== AuthTokenType.REFRESH ||
      located.familyId === null
    ) {
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, located.userId);
      await lockRefreshToken(tx, tokenHash);
      const token = await tx.authToken.findUnique({ where: { tokenHash } });
      if (
        !token ||
        token.tokenType !== AuthTokenType.REFRESH ||
        token.familyId === null
      ) {
        return;
      }
      await revokeOpenRefreshTokens(tx, { familyId: token.familyId }, now);
    });
  }

  async findAuthenticatedUser(
    userId: string,
    familyId: string,
    now: Date,
  ): Promise<AuthenticatedUser | undefined> {
    if (!isUuid(userId) || !isUuid(familyId)) {
      return undefined;
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.disabledAt !== null) {
      return undefined;
    }
    const role = toGlobalRole(user.globalRole);
    if (!role) {
      return undefined;
    }
    const active = await this.prisma.authToken.findFirst({
      where: {
        userId: user.id,
        familyId,
        tokenType: AuthTokenType.REFRESH,
        usedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    if (!active) {
      return undefined;
    }
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      globalRole: role,
      emailVerified: user.emailVerifiedAt !== null,
    };
  }
}

function issueRefreshSecret(now: Date): RefreshSecret {
  const rawToken = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
  return {
    rawToken,
    tokenHash: hashRefreshToken(rawToken),
    expiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
  };
}

function toSessionUser(user: {
  id: string;
  email: string;
  displayName: string;
  globalRole: string;
  emailVerifiedAt: Date | null;
  disabledAt: Date | null;
}): SessionUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    globalRole: user.globalRole,
    emailVerifiedAt: user.emailVerifiedAt,
    disabledAt: user.disabledAt,
  };
}

async function lockRefreshToken(
  tx: Prisma.TransactionClient,
  tokenHash: string,
): Promise<void> {
  await tx.$queryRaw`
    -- lock:auth_token
    SELECT id
    FROM auth_tokens
    WHERE token_hash = ${tokenHash}
      AND token_type = CAST(${AuthTokenType.REFRESH} AS "auth_token_type")
    FOR UPDATE
  `;
}

async function revokeOpenRefreshTokens(
  tx: Prisma.TransactionClient,
  scope: { userId: string } | { familyId: string },
  now: Date,
): Promise<void> {
  await tx.authToken.updateMany({
    where: {
      ...scope,
      tokenType: AuthTokenType.REFRESH,
      revokedAt: null,
    },
    data: { revokedAt: now },
  });
}
