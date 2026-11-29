import { createHash } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { households, memberships, sessions, users } from '../db/schema';
import { AppError } from '../errors';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthUser {
  id: string;
  openid: string;
  nickname: string | null;
}

export interface HouseholdContext {
  householdId: string;
  isCook: boolean;
  isOwner: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser;
    household: HouseholdContext;
  }
}

export const notFound = () => new AppError(404, ERROR_CODES.NOT_FOUND, '资源不存在');
const unauthorized = () => new AppError(401, ERROR_CODES.UNAUTHORIZED, '请重新登录');

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export type AccessHook = (request: FastifyRequest) => Promise<void>;

export interface Access {
  /** Bearer-token auth with sliding 30-day renewal; sets `request.user`. 401 otherwise. */
  requireUser: AccessHook;
  /**
   * Authenticates, then requires an active membership in an open household named by `X-Household-Id`;
   * sets `request.user` and `request.household`. Anything else (missing/malformed header, non-member,
   * left, closed household) is 404. Sufficient on its own; no need to also list `requireUser`.
   */
  requireHousehold: AccessHook;
}

export function buildAccess(db: Database, now: () => Date): Access {
  const requireUser: AccessHook = async request => {
    if (request.user) return;
    const match = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '');
    if (!match) throw unauthorized();
    const at = now();
    const [session] = await db
      .update(sessions)
      .set({ expiresAt: new Date(at.getTime() + SESSION_TTL_MS) })
      .where(and(eq(sessions.tokenHash, hashToken(match[1]!)), gt(sessions.expiresAt, at)))
      .returning({ userId: sessions.userId });
    if (!session) throw unauthorized();
    const [user] = await db
      .select({ id: users.id, openid: users.openid, nickname: users.nickname })
      .from(users)
      .where(eq(users.id, session.userId));
    if (!user) throw unauthorized();
    request.user = user;
  };

  const requireHousehold: AccessHook = async request => {
    await requireUser(request);
    const parsed = z.uuid().safeParse(request.headers['x-household-id']);
    if (!parsed.success) throw notFound();
    const householdId = parsed.data.toLowerCase();
    const [member] = await db
      .select({ isCook: memberships.isCook, isOwner: memberships.isOwner })
      .from(memberships)
      .innerJoin(households, eq(households.id, memberships.householdId))
      .where(and(
        eq(memberships.householdId, householdId),
        eq(memberships.userId, request.user.id),
        isNull(memberships.leftAt),
        isNull(households.closedAt),
      ));
    if (!member) throw notFound();
    request.household = { householdId, ...member };
  };

  return { requireUser, requireHousehold };
}
