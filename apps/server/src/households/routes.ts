import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_DISH_CATEGORIES,
  ERROR_CODES,
  createHouseholdBodySchema,
  loginBodySchema,
  setCookBodySchema,
  updateProfileBodySchema,
} from '@family-meal/shared';
import type {
  HouseholdMember,
  HouseholdSummary,
  InviteCreated,
  InvitePreview,
  LoginResponse,
  UserProfile,
} from '@family-meal/shared';
import { and, asc, count, eq, gt, isNull, ne } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { dishCategories, households, images, invites, memberships, sessions, users } from '../db/schema';
import { imageVisibleUrl } from '../dishes/images';
import type { ImageRow } from '../dishes/images';
import { AppError } from '../errors';
import type { ObjectStorage } from '../providers/cloud-storage';
import { WechatError } from '../providers/wechat';
import type { ContentChecker, WechatAuth } from '../providers/wechat';
import { SESSION_TTL_MS, buildAccess, hashToken, notFound } from './access';
import type { Access } from './access';
import { lockOpenHousehold } from './locking';
import type { Tx } from './locking';
import { requireCleanText } from './moderation';

export { buildAccess } from './access';
export type { Access, AuthUser, HouseholdContext } from './access';
export { lockOpenHousehold } from './locking';
export type { Tx } from './locking';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** msg_sec_check scene 1 (资料): nicknames and household names. */
const PROFILE_SCENE = 1;
/** errcodes from code2Session that mean "this code cannot log in" rather than "WeChat is down". */
const REJECTED_CODE_ERRCODES = new Set([40029, 40226]);

export interface HouseholdRouteDeps {
  db: Database;
  auth: WechatAuth;
  checker: Pick<ContentChecker, 'checkText'>;
  storage: ObjectStorage;
  now: () => Date;
  /**
   * True when the user is the responsible cook of an open or locked meal in the household. Runs inside the
   * same transaction that holds the household lock, before any cook-duty-ending change is applied.
   */
  hasActiveMeals: (tx: Tx, householdId: string, userId: string) => Promise<boolean>;
}

const householdParams = z.object({ id: z.string() });
const memberParams = z.object({ id: z.string(), userId: z.uuid() });
const inviteParams = z.object({ token: z.string().min(1).max(128) });

const summaryColumns = {
  id: households.id,
  name: households.name,
  timezone: households.timezone,
  isCook: memberships.isCook,
  isOwner: memberships.isOwner,
  createdAt: households.createdAt,
};

type SummaryRow = Omit<HouseholdSummary, 'createdAt'> & { createdAt: Date };
const toSummary = ({ createdAt, ...row }: SummaryRow): HouseholdSummary => ({ ...row, createdAt: createdAt.toISOString() });

const avatarColumns = { ownerId: images.ownerId, objectKey: images.objectKey, checkStatus: images.checkStatus };

const activeMember = (householdId: string, userId: string) =>
  and(eq(memberships.householdId, householdId), eq(memberships.userId, userId), isNull(memberships.leftAt));

const inviteGone = () => new AppError(404, ERROR_CODES.NOT_FOUND, '邀请已失效');

/** An owner-removed member may come back only through an invite created after the removal. */
const predatesRemoval = (inviteCreatedAt: Date, removedAt: Date | null) =>
  removedAt !== null && inviteCreatedAt <= removedAt;

/**
 * Registers the account, household and invite routes and returns the access hooks they use. Call it before
 * `app.ready()`; other route modules must reuse the returned `Access` instead of calling `buildAccess` again.
 */
export function registerHouseholdRoutes(app: FastifyInstance, deps: HouseholdRouteDeps): Access {
  const { db, auth, checker, storage, now, hasActiveMeals } = deps;
  const access = buildAccess(db, now);
  for (const name of ['user', 'household']) {
    if (!app.hasRequestDecorator(name)) app.decorateRequest(name, null);
  }

  /** The guarded member context must agree with the household named in the path; otherwise it is not found. */
  const pathHouseholdId = (request: FastifyRequest, pathId: string) => {
    if (pathId.toLowerCase() !== request.household.householdId) throw notFound();
    return request.household.householdId;
  };

  const avatarUrl = (image: Pick<ImageRow, keyof typeof avatarColumns> | null, viewerId: string) =>
    image ? imageVisibleUrl(storage, image, viewerId) : null;

  const readOwnProfile = async (connection: Database | Tx, userId: string): Promise<UserProfile> => {
    const [row] = await connection
      .select({ nickname: users.nickname, avatar: avatarColumns })
      .from(users)
      .leftJoin(images, eq(users.avatarImageId, images.id))
      .where(eq(users.id, userId));
    if (!row) throw notFound();
    return { id: userId, nickname: row.nickname, avatarUrl: avatarUrl(row.avatar, userId) };
  };

  app.post('/auth/login', async (request): Promise<LoginResponse> => {
    const { code } = loginBodySchema.parse(request.body);
    let openid: string;
    try {
      ({ openid } = await auth.code2Session(code));
    } catch (error) {
      if (!(error instanceof WechatError)) throw error;
      request.log.error({ err: error }, 'code2Session failed');
      if (error.errcode !== undefined && REJECTED_CODE_ERRCODES.has(error.errcode)) {
        throw new AppError(401, ERROR_CODES.UNAUTHORIZED, '登录失败，请重试');
      }
      throw new AppError(503, ERROR_CODES.INTERNAL, '微信登录暂不可用，请稍后重试');
    }
    const token = randomBytes(32).toString('base64url');
    const at = now();
    return db.transaction(async tx => {
      // No-op update on a duplicate openid, then read the row back: either way `users` has exactly this openid.
      await tx.insert(users).values({ openid }).onDuplicateKeyUpdate({ set: { openid } });
      const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.openid, openid));
      await tx.insert(sessions).values({
        tokenHash: hashToken(token),
        userId: user!.id,
        expiresAt: new Date(at.getTime() + SESSION_TTL_MS),
      });
      return { token, user: await readOwnProfile(tx, user!.id) };
    });
  });

  app.get('/me', { preHandler: access.requireUser }, request => readOwnProfile(db, request.user.id));

  app.put('/me', { preHandler: access.requireUser }, async request => {
    const { nickname, avatarImageId } = updateProfileBodySchema.parse(request.body);
    const { id, openid } = request.user;
    if (nickname !== undefined) await requireCleanText(checker, openid, PROFILE_SCENE, nickname);
    return db.transaction(async tx => {
      if (avatarImageId !== undefined && avatarImageId !== null) {
        const [avatar] = await tx.select({ id: images.id }).from(images).where(and(
          eq(images.id, avatarImageId),
          eq(images.ownerId, id),
          eq(images.purpose, 'avatar'),
          ne(images.checkStatus, 'uploading'),
        )).for('share');
        if (!avatar) throw new AppError(422, ERROR_CODES.VALIDATION_FAILED, '请选择您已上传的头像');
      }
      await tx.update(users).set({ nickname, avatarImageId }).where(eq(users.id, id));
      return readOwnProfile(tx, id);
    });
  });

  app.get('/households', { preHandler: access.requireUser }, async request => {
    const rows = await db
      .select(summaryColumns)
      .from(memberships)
      .innerJoin(households, eq(households.id, memberships.householdId))
      .where(and(
        eq(memberships.userId, request.user.id),
        isNull(memberships.leftAt),
        isNull(households.closedAt),
      ))
      .orderBy(asc(memberships.joinedAt), asc(households.id));
    return { households: rows.map(toSummary) };
  });

  app.post('/households', { preHandler: access.requireUser }, async (request, reply) => {
    const { name } = createHouseholdBodySchema.parse(request.body);
    await requireCleanText(checker, request.user.openid, PROFILE_SCENE, name);
    const at = now();
    const created: HouseholdSummary = await db.transaction(async tx => {
      const householdId = randomUUID();
      await tx.insert(households).values({ id: householdId, name, createdAt: at });
      await tx.insert(memberships).values({
        householdId,
        userId: request.user.id,
        isOwner: true,
        joinedAt: at,
      });
      await tx.insert(dishCategories).values(
        DEFAULT_DISH_CATEGORIES.map((category, sortOrder) => ({ householdId, name: category, sortOrder })),
      );
      const [household] = await tx.select({ timezone: households.timezone }).from(households).where(eq(households.id, householdId));
      return toSummary({ id: householdId, name, timezone: household!.timezone, isCook: false, isOwner: true, createdAt: at });
    });
    return reply.code(201).send(created);
  });

  app.get('/households/:id/members', { preHandler: access.requireHousehold }, async request => {
    const householdId = pathHouseholdId(request, householdParams.parse(request.params).id);
    const rows = await db
      .select({
        userId: memberships.userId,
        nickname: users.nickname,
        avatar: avatarColumns,
        isCook: memberships.isCook,
        isOwner: memberships.isOwner,
        joinedAt: memberships.joinedAt,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .leftJoin(images, eq(users.avatarImageId, images.id))
      .where(and(eq(memberships.householdId, householdId), isNull(memberships.leftAt)))
      .orderBy(asc(memberships.joinedAt), asc(memberships.userId));
    const members: HouseholdMember[] = rows.map(({ avatar, joinedAt, ...member }) => ({
      ...member,
      joinedAt: joinedAt.toISOString(),
      avatarUrl: avatarUrl(avatar, request.user.id),
    }));
    return { members };
  });

  app.put('/households/:id/cook', { preHandler: access.requireHousehold }, async request => {
    const householdId = pathHouseholdId(request, householdParams.parse(request.params).id);
    const { isCook } = setCookBodySchema.parse(request.body);
    const userId = request.user.id;
    return db.transaction(async tx => {
      if (!(await lockOpenHousehold(tx, householdId))) throw notFound();
      const [member] = await tx.select({ isCook: memberships.isCook }).from(memberships).where(activeMember(householdId, userId));
      if (!member) throw notFound();
      if (member.isCook === isCook) return { isCook };
      if (!isCook && (await hasActiveMeals(tx, householdId, userId))) {
        throw new AppError(409, ERROR_CODES.CONFLICT, '请先处理您负责的开放点单或已锁定餐次');
      }
      await tx.update(memberships).set({ isCook }).where(activeMember(householdId, userId));
      return { isCook };
    });
  });

  app.post('/households/:id/invites', { preHandler: access.requireHousehold }, async (request, reply) => {
    const householdId = pathHouseholdId(request, householdParams.parse(request.params).id);
    const token = randomBytes(24).toString('base64url');
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + INVITE_TTL_MS);
    await db.transaction(async tx => {
      if (!(await lockOpenHousehold(tx, householdId))) throw notFound();
      const [member] = await tx.select({ userId: memberships.userId }).from(memberships).where(activeMember(householdId, request.user.id));
      if (!member) throw notFound();
      await tx.insert(invites).values({ token, householdId, inviterId: request.user.id, createdAt, expiresAt });
    });
    const body: InviteCreated = { token, expiresAt: expiresAt.toISOString() };
    return reply.code(201).send(body);
  });

  app.get('/invites/:token', { preHandler: access.requireUser }, async (request): Promise<InvitePreview> => {
    const { token } = inviteParams.parse(request.params);
    const [invite] = await db
      .select({
        householdId: households.id,
        householdName: households.name,
        inviterId: users.id,
        inviterNickname: users.nickname,
        inviterAvatar: avatarColumns,
        createdAt: invites.createdAt,
      })
      .from(invites)
      .innerJoin(households, eq(households.id, invites.householdId))
      .innerJoin(users, eq(users.id, invites.inviterId))
      .leftJoin(images, eq(users.avatarImageId, images.id))
      .where(and(eq(invites.token, token), gt(invites.expiresAt, now()), isNull(households.closedAt)));
    if (!invite) throw inviteGone();
    const [membership] = await db
      .select({ leftAt: memberships.leftAt, removedAt: memberships.removedAt })
      .from(memberships)
      .where(and(eq(memberships.householdId, invite.householdId), eq(memberships.userId, request.user.id)));
    if (membership?.leftAt && predatesRemoval(invite.createdAt, membership.removedAt)) throw inviteGone();
    const member = membership && membership.leftAt === null ? membership : undefined;
    const [members] = await db
      .select({ value: count() })
      .from(memberships)
      .where(and(eq(memberships.householdId, invite.householdId), isNull(memberships.leftAt)));
    return {
      household: { id: invite.householdId, name: invite.householdName, memberCount: members!.value },
      inviter: { id: invite.inviterId, nickname: invite.inviterNickname, avatarUrl: avatarUrl(invite.inviterAvatar, request.user.id) },
      isMember: member !== undefined,
    };
  });

  app.post('/invites/:token/join', { preHandler: access.requireUser }, async (request): Promise<HouseholdSummary> => {
    const { token } = inviteParams.parse(request.params);
    const userId = request.user.id;
    return db.transaction(async tx => {
      const [found] = await tx.select({ householdId: invites.householdId }).from(invites).where(eq(invites.token, token));
      if (!found) throw inviteGone();
      // Serializes with leave/remove: after the lock the household is either open with settled members or closed.
      const household = await lockOpenHousehold(tx, found.householdId);
      if (!household) throw inviteGone();
      const at = now();
      const [invite] = await tx
        .select({ createdAt: invites.createdAt })
        .from(invites)
        .where(and(eq(invites.token, token), gt(invites.expiresAt, at)));
      if (!invite) throw inviteGone();
      const [existing] = await tx
        .select({ leftAt: memberships.leftAt, removedAt: memberships.removedAt })
        .from(memberships)
        .where(and(eq(memberships.householdId, household.id), eq(memberships.userId, userId)));
      if (!existing) {
        await tx.insert(memberships).values({ householdId: household.id, userId, joinedAt: at });
      } else if (existing.leftAt) {
        if (predatesRemoval(invite.createdAt, existing.removedAt)) throw inviteGone();
        await tx
          .update(memberships)
          .set({ leftAt: null, removedAt: null, isCook: false, isOwner: false, joinedAt: at })
          .where(and(eq(memberships.householdId, household.id), eq(memberships.userId, userId)));
      }
      const [summary] = await tx
        .select(summaryColumns)
        .from(memberships)
        .innerJoin(households, eq(households.id, memberships.householdId))
        .where(activeMember(household.id, userId));
      return toSummary(summary!);
    });
  });

  app.delete('/households/:id/members/:userId', { preHandler: access.requireHousehold }, async (request, reply) => {
    const params = memberParams.safeParse(request.params);
    if (!params.success) throw notFound();
    const householdId = pathHouseholdId(request, params.data.id);
    const targetId = params.data.userId.toLowerCase();
    const actorId = request.user.id;
    await db.transaction(async tx => {
      if (!(await lockOpenHousehold(tx, householdId))) throw notFound();
      const [actor] = await tx.select({ isOwner: memberships.isOwner }).from(memberships).where(activeMember(householdId, actorId));
      if (!actor) throw notFound();
      if (targetId !== actorId && !actor.isOwner) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, '只有所有者可以移除成员');
      }
      const [target] = targetId === actorId
        ? [actor]
        : await tx.select({ isOwner: memberships.isOwner }).from(memberships).where(activeMember(householdId, targetId));
      if (!target) throw notFound();
      if (await hasActiveMeals(tx, householdId, targetId)) {
        throw new AppError(409, ERROR_CODES.CONFLICT, '请先处理负责的开放点单或已锁定餐次');
      }
      const at = now();
      await tx
        .update(memberships)
        .set({ leftAt: at, removedAt: targetId === actorId ? null : at, isOwner: false, isCook: false })
        .where(activeMember(householdId, targetId));
      const [successor] = await tx
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(and(eq(memberships.householdId, householdId), isNull(memberships.leftAt)))
        .orderBy(asc(memberships.joinedAt), asc(memberships.userId))
        .limit(1);
      if (!successor) {
        await tx.update(households).set({ closedAt: at }).where(eq(households.id, householdId));
        await tx.delete(invites).where(eq(invites.householdId, householdId));
      } else if (target.isOwner) {
        await tx.update(memberships).set({ isOwner: true }).where(activeMember(householdId, successor.userId));
      }
    });
    return reply.code(204).send();
  });

  return access;
}
