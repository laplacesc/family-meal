import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { HouseholdMember, HouseholdSummary, InviteCreated, InvitePreview, LoginResponse } from '@family-meal/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { households, images, invites, memberships, sessions, users } from '../src/db/schema';
import { applyImageVerdict } from '../src/dishes/images';
import { deleteExpiredSessions, hashToken } from '../src/households/access';
import { INVITE_TTL_MS, registerHouseholdRoutes } from '../src/households/routes';
import type { Tx } from '../src/households/routes';
import { WechatError } from '../src/providers/wechat';
import { FakeContentChecker, FakeObjectStorage, FakeWechatAuth } from './fixtures/providers';
import { testDb } from './fixtures/database';

const DAY = 24 * 60 * 60 * 1000;
const { db } = testDb();

let app: FastifyInstance;
let auth: FakeWechatAuth;
let checker: FakeContentChecker;
let clock: Date;
/** users the injected duty check reports as responsible for an open/locked meal */
let busy: Set<string>;
/** what the duty check observed: whether another connection is blocked from locking the household row */
let dutyChecks: { householdId: string; userId: string; locked: boolean }[];

async function isLockedByOther(householdId: string) {
  try {
    await db.select().from(households).where(eq(households.id, householdId)).for('update', { noWait: true });
    return false;
  } catch {
    return true;
  }
}

beforeEach(() => {
  auth = new FakeWechatAuth();
  checker = new FakeContentChecker();
  clock = new Date('2026-03-01T08:00:00Z');
  busy = new Set();
  dutyChecks = [];
  app = buildApp();
  registerHouseholdRoutes(app, {
    db,
    auth,
    checker,
    storage: new FakeObjectStorage(),
    now: () => clock,
    hasActiveMeals: async (_tx: Tx, householdId, userId) => {
      dutyChecks.push({ householdId, userId, locked: await isLockedByOther(householdId) });
      return busy.has(userId);
    },
  });
});
afterEach(() => app.close());

interface Caller {
  token: string;
  id: string;
}

async function login(code: string): Promise<Caller & { response: LoginResponse }> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { code } });
  expect(res.statusCode).toBe(200);
  const response: LoginResponse = res.json();
  return { token: response.token, id: response.user.id, response };
}

const call = (who: Caller, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, household?: string) =>
  app.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${who.token}`, ...(household ? { 'x-household-id': household } : {}) },
  });

async function createHousehold(who: Caller, name = '周家饭桌') {
  const res = await call(who, 'POST', '/households', { name });
  expect(res.statusCode).toBe(201);
  return res.json<HouseholdSummary>();
}

async function invite(who: Caller, householdId: string) {
  const res = await call(who, 'POST', `/households/${householdId}/invites`, {}, householdId);
  expect(res.statusCode).toBe(201);
  return res.json<InviteCreated>();
}

async function join(who: Caller, token: string) {
  return call(who, 'POST', `/invites/${token}/join`);
}

/** owner + one joined member, in a fresh household */
async function pair(suffix: string) {
  const owner = await login(`owner-${suffix}`);
  const member = await login(`member-${suffix}`);
  const household = await createHousehold(owner);
  const { token } = await invite(owner, household.id);
  expect((await join(member, token)).statusCode).toBe(200);
  return { owner, member, household, token };
}

describe('POST /auth/login (3.2)', () => {
  it('creates the user on first login and stores only the token digest', async () => {
    const first = await login('first');
    expect(first.response.user).toEqual({ id: expect.any(String), nickname: null, avatarUrl: null });
    expect(first.token).toMatch(/^[\w-]{43}$/);
    const [row] = await db.select().from(sessions).where(eq(sessions.userId, first.id));
    expect(row!.tokenHash).toBe(hashToken(first.token));
    expect(row!.tokenHash).not.toBe(first.token);
    expect(row!.expiresAt).toEqual(new Date(clock.getTime() + 30 * DAY));
    const [user] = await db.select().from(users).where(eq(users.id, first.id));
    expect(user!.openid).toBe('openid-first');
  });

  it('maps a second login of the same wechat identity to the same user', async () => {
    const a = await login('same');
    const b = await login('same');
    expect(b.id).toBe(a.id);
    expect(b.token).not.toBe(a.token);
    const owned = await db.select().from(users).where(eq(users.openid, 'openid-same'));
    expect(owned).toHaveLength(1);
    expect((await call(a, 'GET', '/me')).statusCode).toBe(200);
    expect((await call(b, 'GET', '/me')).statusCode).toBe(200);
  });

  it('keeps the user and households across devices', async () => {
    const a = await login('multi');
    const household = await createHousehold(a);
    const b = await login('multi');
    const list = await call(b, 'GET', '/households');
    expect(list.json()).toEqual({ households: [expect.objectContaining({ id: household.id })] });
  });

  it('rejects a wechat-refused code with 401 and an unreachable wechat with 503', async () => {
    auth.invalid.add('bad');
    const refused = await app.inject({ method: 'POST', url: '/auth/login', payload: { code: 'bad' } });
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.code).toBe(ERROR_CODES.UNAUTHORIZED);
    auth.code2Session = () => Promise.reject(new WechatError('code2Session', 'unavailable', true));
    const unavailable = await app.inject({ method: 'POST', url: '/auth/login', payload: { code: 'ok' } });
    expect(unavailable.statusCode).toBe(503);
    const missing = await app.inject({ method: 'POST', url: '/auth/login', payload: {} });
    expect(missing.statusCode).toBe(422);
  });

  it('answers 401 for missing, unknown and malformed tokens', async () => {
    for (const authorization of [undefined, 'Bearer nope', 'Basic abc', 'Bearer']) {
      const res = await app.inject({ url: '/me', headers: authorization ? { authorization } : {} });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe(ERROR_CODES.UNAUTHORIZED);
    }
  });

  it('answers 401 once the token has expired', async () => {
    const who = await login('expiring');
    clock = new Date(clock.getTime() + 30 * DAY + 1);
    const res = await call(who, 'GET', '/me');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe(ERROR_CODES.UNAUTHORIZED);
  });

  it('renews the token for 30 days on each use', async () => {
    const who = await login('sliding');
    clock = new Date(clock.getTime() + 20 * DAY);
    expect((await call(who, 'GET', '/me')).statusCode).toBe(200);
    clock = new Date(clock.getTime() + 20 * DAY);
    expect((await call(who, 'GET', '/me')).statusCode).toBe(200);
    const [row] = await db.select().from(sessions).where(eq(sessions.tokenHash, hashToken(who.token)));
    expect(row!.expiresAt).toEqual(new Date(clock.getTime() + 30 * DAY));
  });

  it('writes the renewal at most once a day', async () => {
    const who = await login('renew-throttle');
    const expiry = async () =>
      (await db.select().from(sessions).where(eq(sessions.tokenHash, hashToken(who.token))))[0]!.expiresAt;
    const issued = await expiry();
    clock = new Date(clock.getTime() + 12 * 60 * 60 * 1000);
    expect((await call(who, 'GET', '/me')).statusCode).toBe(200);
    expect(await expiry()).toEqual(issued);
    clock = new Date(clock.getTime() + 13 * 60 * 60 * 1000);
    expect((await call(who, 'GET', '/me')).statusCode).toBe(200);
    expect(await expiry()).toEqual(new Date(clock.getTime() + 30 * DAY));
  });

  it('deletes expired sessions', async () => {
    const stale = await login('session-stale');
    clock = new Date(clock.getTime() + 15 * DAY);
    const fresh = await login('session-fresh');
    clock = new Date(clock.getTime() + 15 * DAY + 1);
    expect(await deleteExpiredSessions(db, clock)).toBeGreaterThanOrEqual(1);
    const left = await db.select().from(sessions).where(inArray(sessions.tokenHash, [hashToken(stale.token), hashToken(fresh.token)]));
    expect(left.map(row => row.tokenHash)).toEqual([hashToken(fresh.token)]);
  });
});

describe('PUT /me nickname (3.3)', () => {
  it('saves a clean nickname and reports it from /me', async () => {
    const who = await login('nick');
    const res = await call(who, 'PUT', '/me', { nickname: '  阿爸  ' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: who.id, nickname: '阿爸', avatarUrl: null });
    expect((await call(who, 'GET', '/me')).json()).toEqual({ id: who.id, nickname: '阿爸', avatarUrl: null });
    expect(checker.texts.at(-1)).toMatchObject({ openid: 'openid-nick', scene: 1, text: '阿爸' });
  });

  it('rejects a flagged nickname with 422 and leaves the old one', async () => {
    const who = await login('nick-bad');
    await call(who, 'PUT', '/me', { nickname: '阿妈' });
    const res = await call(who, 'PUT', '/me', { nickname: '违规昵称' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe(ERROR_CODES.CONTENT_REJECTED);
    expect(res.body).not.toContain('违规');
    expect((await call(who, 'GET', '/me')).json().nickname).toBe('阿妈');
  });

  it('rejects with 503 and keeps the nickname when the checker is unavailable', async () => {
    const who = await login('nick-down');
    await call(who, 'PUT', '/me', { nickname: '阿妈' });
    checker.unavailable = true;
    const res = await call(who, 'PUT', '/me', { nickname: '新名字' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe(ERROR_CODES.MODERATION_UNAVAILABLE);
    checker.unavailable = false;
    expect((await call(who, 'GET', '/me')).json().nickname).toBe('阿妈');
  });

  it.each(['', '   ', 'x'.repeat(21)])('rejects invalid nickname %j with 422', async nickname => {
    const who = await login('nick-shape');
    const res = await call(who, 'PUT', '/me', { nickname });
    expect(res.statusCode).toBe(422);
  });
});

describe('PUT /me avatar (3.3)', () => {
  it.each(['pass', 'blocked'] as const)('gives other members a URL only when the avatar verdict is pass (verdict=%s)', async verdict => {
    const { owner, member, household, token } = await pair(`avatar-${verdict}`);
    const traceId = `avatar-${verdict}`;
    const objectKey = `avatars/${owner.id}/image.png`;
    const avatar = { id: randomUUID() };
    await db.insert(images).values({ id: avatar.id, ownerId: owner.id, purpose: 'avatar', objectKey, traceId, checkStatus: 'checking' });
    const avatarUrl = `https://fake-bucket.cos.test/${objectKey}?signed=1`;
    const result = await call(owner, 'PUT', '/me', { nickname: '阿爸', avatarImageId: avatar.id });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ id: owner.id, nickname: '阿爸', avatarUrl });
    expect((await login(`owner-avatar-${verdict}`)).response.user.avatarUrl).toBe(avatarUrl);

    const peerView = async () => {
      const response = await call(member, 'GET', `/households/${household.id}/members`, undefined, household.id);
      return response.json<{ members: HouseholdMember[] }>().members.find(entry => entry.userId === owner.id)?.avatarUrl;
    };
    const inviteView = async () => (await call(member, 'GET', `/invites/${token}`)).json<InvitePreview>().inviter.avatarUrl;
    expect(await peerView()).toBeNull();
    expect(await inviteView()).toBeNull();

    await applyImageVerdict(db, traceId, verdict);
    expect(await peerView()).toBe(verdict === 'pass' ? avatarUrl : null);
    expect(await inviteView()).toBe(verdict === 'pass' ? avatarUrl : null);
    expect((await call(owner, 'GET', '/me')).json()).toEqual({ id: owner.id, nickname: '阿爸', avatarUrl });

    const cleared = await call(owner, 'PUT', '/me', { avatarImageId: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ id: owner.id, nickname: '阿爸', avatarUrl: null });
    expect(await peerView()).toBeNull();
    expect(checker.texts.filter(entry => entry.text === '阿爸')).toHaveLength(1);
  });

  it('rejects an unfinished upload, a dish image, and another user’s avatar without changing the profile', async () => {
    const { owner, member, household } = await pair('avatar-invalid');
    const uploaded = [
      { id: randomUUID(), ownerId: owner.id, purpose: 'avatar' as const, objectKey: 'uploading' },
      { id: randomUUID(), ownerId: owner.id, householdId: household.id, purpose: 'dish' as const, objectKey: 'dish', checkStatus: 'pass' as const },
      { id: randomUUID(), ownerId: member.id, purpose: 'avatar' as const, objectKey: 'other-avatar', checkStatus: 'pass' as const },
    ];
    await db.insert(images).values(uploaded);
    for (const { id: avatarImageId } of uploaded) {
      const response = await call(owner, 'PUT', '/me', { nickname: '新昵称', avatarImageId });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe(ERROR_CODES.VALIDATION_FAILED);
    }
    expect((await call(owner, 'PUT', '/me', {})).statusCode).toBe(422);
    expect((await call(owner, 'GET', '/me')).json()).toEqual({ id: owner.id, nickname: null, avatarUrl: null });
  });
});

describe('household context (3.4)', () => {
  it('attaches member context and answers 404 for non-members, left members and bad headers', async () => {
    const { owner, member, household } = await pair('ctx');
    const stranger = await login('stranger');
    expect((await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(200);
    for (const header of [household.id.toUpperCase(), household.id]) {
      expect((await call(member, 'GET', `/households/${household.id}/members`, undefined, header)).statusCode).toBe(200);
    }
    const hidden = await call(stranger, 'GET', `/households/${household.id}/members`, undefined, household.id);
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json()).toEqual({ error: { code: ERROR_CODES.NOT_FOUND, message: expect.any(String) } });
    // missing and malformed header are indistinguishable from a missing household
    expect((await call(owner, 'GET', `/households/${household.id}/members`)).statusCode).toBe(404);
    expect((await call(owner, 'GET', `/households/${household.id}/members`, undefined, 'not-a-uuid')).statusCode).toBe(404);
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect((await call(owner, 'GET', `/households/${unknown}/members`, undefined, unknown)).statusCode).toBe(404);
    // unauthenticated stays 401
    expect((await app.inject({ url: `/households/${household.id}/members`, headers: { 'x-household-id': household.id } })).statusCode).toBe(401);
  });

  it('requires the path household to match the guarded context', async () => {
    const owner = await login('mismatch');
    const own = await createHousehold(owner);
    const other = await createHousehold(owner, '另一家');
    for (const [method, suffix] of [['GET', '/members'], ['PUT', '/cook'], ['POST', '/invites']] as const) {
      const res = await call(owner, method, `/households/${other.id}${suffix}`, method === 'GET' ? undefined : { isCook: true }, own.id);
      expect(res.statusCode).toBe(404);
    }
    const del = await call(owner, 'DELETE', `/households/${other.id}/members/${owner.id}`, undefined, own.id);
    expect(del.statusCode).toBe(404);
    expect((await call(owner, 'GET', '/households')).json().households).toHaveLength(2);
  });

  it('exposes isCook and isOwner from the membership of the named household only', async () => {
    const { owner, member, household } = await pair('flags');
    const res = await call(member, 'GET', '/households');
    expect(res.json().households).toEqual([{ ...household, isCook: false, isOwner: false }]);
    expect((await call(owner, 'GET', '/households')).json().households[0]).toMatchObject({ isOwner: true });
  });
});

describe('create household and list (3.5)', () => {
  it('creates a household owned by the creator and lists it', async () => {
    const who = await login('creator');
    const created = await createHousehold(who, ' 周家饭桌 ');
    expect(created).toEqual({ id: expect.any(String), name: '周家饭桌', timezone: 'Asia/Shanghai', isCook: false, isOwner: true, createdAt: clock.toISOString() });
    const [row] = await db.select().from(memberships).where(eq(memberships.householdId, created.id));
    expect(row).toMatchObject({ userId: who.id, isOwner: true, isCook: false, leftAt: null });
    expect((await call(who, 'GET', '/households')).json()).toEqual({ households: [created] });
    const members = await call(who, 'GET', `/households/${created.id}/members`, undefined, created.id);
    expect(members.json<{ members: HouseholdMember[] }>().members).toEqual([
      { userId: who.id, nickname: null, avatarUrl: null, isCook: false, isOwner: true, joinedAt: clock.toISOString() },
    ]);
  });

  it('rejects a flagged name and creates nothing', async () => {
    const who = await login('creator-bad');
    const res = await call(who, 'POST', '/households', { name: '违规家庭' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe(ERROR_CODES.CONTENT_REJECTED);
    expect((await call(who, 'GET', '/households')).json()).toEqual({ households: [] });
    expect(await db.select().from(memberships).where(eq(memberships.userId, who.id))).toHaveLength(0);
    checker.unavailable = true;
    expect((await call(who, 'POST', '/households', { name: '好名字' })).statusCode).toBe(503);
  });

  it('lists only the caller’s open households', async () => {
    const a = await login('lister-a');
    const b = await login('lister-b');
    await createHousehold(a, 'A');
    await createHousehold(b, 'B');
    expect((await call(a, 'GET', '/households')).json().households.map((h: HouseholdSummary) => h.name)).toEqual(['A']);
  });
});

describe('invites (3.6)', () => {
  it('previews household and inviter, then joins as a non-cook member', async () => {
    const owner = await login('inviter');
    await call(owner, 'PUT', '/me', { nickname: '阿爸' });
    const household = await createHousehold(owner);
    const created = await invite(owner, household.id);
    expect(created.token).toMatch(/^[\w-]{32}$/);
    expect(created.expiresAt).toBe(new Date(clock.getTime() + INVITE_TTL_MS).toISOString());
    const guest = await login('guest');
    const preview = await call(guest, 'GET', `/invites/${created.token}`);
    expect(preview.json<InvitePreview>()).toEqual({
      household: { id: household.id, name: '周家饭桌', memberCount: 1 },
      inviter: { id: owner.id, nickname: '阿爸', avatarUrl: null },
      isMember: false,
    });
    const joined = await join(guest, created.token);
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toEqual({ id: household.id, name: '周家饭桌', timezone: 'Asia/Shanghai', isCook: false, isOwner: false, createdAt: household.createdAt });
    expect((await call(guest, 'GET', `/invites/${created.token}`)).json<InvitePreview>().household.memberCount).toBe(2);
    expect((await call(guest, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(200);
  });

  it('can be used by several people', async () => {
    const owner = await login('multi-owner');
    const household = await createHousehold(owner);
    const { token } = await invite(owner, household.id);
    for (const name of ['a', 'b', 'c']) expect((await join(await login(`multi-${name}`), token)).statusCode).toBe(200);
    const members = await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id);
    expect(members.json().members).toHaveLength(4);
  });

  it('is invalid after 7 days for preview and join', async () => {
    const owner = await login('exp-owner');
    const household = await createHousehold(owner);
    const { token } = await invite(owner, household.id);
    const guest = await login('exp-guest');
    clock = new Date(clock.getTime() + INVITE_TTL_MS - 1);
    expect((await call(guest, 'GET', `/invites/${token}`)).statusCode).toBe(200);
    clock = new Date(clock.getTime() + 1);
    // the guest's own session expires after 30 days only, so the 401 path is not involved
    for (const res of [await call(guest, 'GET', `/invites/${token}`), await join(guest, token)]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe(ERROR_CODES.NOT_FOUND);
    }
    expect(await db.select().from(memberships).where(eq(memberships.userId, guest.id))).toHaveLength(0);
  });

  it('does not duplicate an existing member and reports isMember', async () => {
    const { owner, member, household, token } = await pair('dup');
    expect((await call(member, 'GET', `/invites/${token}`)).json().isMember).toBe(true);
    const again = await join(member, token);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: household.id, isOwner: false });
    expect((await join(owner, token)).json()).toMatchObject({ id: household.id, isOwner: true });
    const rows = await db.select().from(memberships).where(eq(memberships.householdId, household.id));
    expect(rows).toHaveLength(2);
  });

  it('answers 404 for unknown tokens and requires login', async () => {
    const who = await login('unknown-invite');
    expect((await call(who, 'GET', '/invites/nope')).statusCode).toBe(404);
    expect((await join(who, 'nope')).statusCode).toBe(404);
    expect((await app.inject({ url: '/invites/nope' })).statusCode).toBe(401);
  });

  it('lets any member invite, but not outsiders', async () => {
    const { member, household } = await pair('who-invites');
    const stranger = await login('who-invites-stranger');
    expect((await call(member, 'POST', `/households/${household.id}/invites`, {}, household.id)).statusCode).toBe(201);
    expect((await call(stranger, 'POST', `/households/${household.id}/invites`, {}, household.id)).statusCode).toBe(404);
  });

  it('lets a former member rejoin without their old roles', async () => {
    const { owner, member, household, token } = await pair('rejoin');
    await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: true }, household.id);
    expect((await call(member, 'DELETE', `/households/${household.id}/members/${member.id}`, undefined, household.id)).statusCode).toBe(204);
    clock = new Date(clock.getTime() + DAY);
    const back = await join(member, token);
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({ isCook: false, isOwner: false });
    const rows = await db.select().from(memberships).where(eq(memberships.householdId, household.id));
    expect(rows).toHaveLength(2);
    expect(owner.id).not.toBe(member.id);
  });
});

describe('cook identity (3.7)', () => {
  it('turns on and off per household without approval', async () => {
    const { owner, member, household } = await pair('cook');
    const other = await createHousehold(member, '另一家');
    const on = await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: true }, household.id);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ isCook: true });
    const mine = (await call(member, 'GET', '/households')).json<{ households: HouseholdSummary[] }>().households;
    expect(mine.find(h => h.id === household.id)).toMatchObject({ isCook: true });
    expect(mine.find(h => h.id === other.id)).toMatchObject({ isCook: false });
    const members = (await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id)).json<{ members: HouseholdMember[] }>();
    expect(members.members.find(m => m.userId === member.id)).toMatchObject({ isCook: true });
    expect(members.members.find(m => m.userId === owner.id)).toMatchObject({ isCook: false });
    const off = await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: false }, household.id);
    expect(off.json()).toEqual({ isCook: false });
  });

  it('refuses to turn off while responsible for open or locked meals, but still allows turning on', async () => {
    const { member, household } = await pair('cook-busy');
    await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: true }, household.id);
    busy.add(member.id);
    const refused = await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: false }, household.id);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe(ERROR_CODES.CONFLICT);
    expect((await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: true }, household.id)).statusCode).toBe(200);
    const [row] = await db.select().from(memberships).where(and(eq(memberships.householdId, household.id), eq(memberships.userId, member.id)));
    expect(row!.isCook).toBe(true);
    busy.delete(member.id);
    expect((await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: false }, household.id)).statusCode).toBe(200);
  });

  it('runs the duty check inside the transaction holding the household lock', async () => {
    const { member, owner, household } = await pair('cook-lock');
    await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: true }, household.id);
    await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: false }, household.id);
    await call(owner, 'DELETE', `/households/${household.id}/members/${member.id}`, undefined, household.id);
    expect(dutyChecks).toEqual([
      { householdId: household.id, userId: member.id, locked: true },
      { householdId: household.id, userId: member.id, locked: true },
    ]);
  });

  it('rejects a non-boolean body with 422', async () => {
    const { member, household } = await pair('cook-shape');
    expect((await call(member, 'PUT', `/households/${household.id}/cook`, { isCook: 'yes' }, household.id)).statusCode).toBe(422);
  });
});

describe('leave and remove (3.8)', () => {
  const del = (who: Caller, household: string, target: string) =>
    call(who, 'DELETE', `/households/${household}/members/${target}`, undefined, household);

  it('lets a member leave: access ends immediately and the member list shrinks', async () => {
    const { owner, member, household } = await pair('leave');
    expect((await del(member, household.id, member.id)).statusCode).toBe(204);
    const after = await call(member, 'GET', `/households/${household.id}/members`, undefined, household.id);
    expect(after.statusCode).toBe(404);
    expect((await call(member, 'GET', '/households')).json()).toEqual({ households: [] });
    const members = await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id);
    expect(members.json().members).toEqual([expect.objectContaining({ userId: owner.id, isOwner: true })]);
    // history keeps the row so past orders and reviews stay attributed
    const [row] = await db.select().from(memberships).where(and(eq(memberships.householdId, household.id), eq(memberships.userId, member.id)));
    expect(row!.leftAt).toEqual(clock);
  });

  it('transfers ownership to the earliest-joined remaining member when the owner leaves', async () => {
    const owner = await login('xfer-owner');
    const household = await createHousehold(owner);
    const { token } = await invite(owner, household.id);
    const second = await login('xfer-second');
    const third = await login('xfer-third');
    clock = new Date(clock.getTime() + 1000);
    await join(second, token);
    clock = new Date(clock.getTime() + 1000);
    await join(third, token);
    expect((await del(owner, household.id, owner.id)).statusCode).toBe(204);
    const members = await call(second, 'GET', `/households/${household.id}/members`, undefined, household.id);
    expect(members.json<{ members: HouseholdMember[] }>().members.map(m => [m.userId, m.isOwner])).toEqual([
      [second.id, true],
      [third.id, false],
    ]);
    expect((await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(404);
  });

  it('closes the household and kills its invites when the last member leaves', async () => {
    const owner = await login('last');
    const household = await createHousehold(owner);
    const { token } = await invite(owner, household.id);
    const guest = await login('last-guest');
    expect((await del(owner, household.id, owner.id)).statusCode).toBe(204);
    const [row] = await db.select().from(households).where(eq(households.id, household.id));
    expect(row!.closedAt).toEqual(clock);
    expect(await db.select().from(invites).where(eq(invites.householdId, household.id))).toHaveLength(0);
    expect((await call(owner, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(404);
    expect((await call(owner, 'GET', '/households')).json()).toEqual({ households: [] });
    expect((await call(guest, 'GET', `/invites/${token}`)).statusCode).toBe(404);
    expect((await join(guest, token)).statusCode).toBe(404);
    expect(await db.select().from(memberships).where(and(eq(memberships.userId, guest.id), isNull(memberships.leftAt)))).toHaveLength(0);
    // cannot mint new invites for the closed household
    expect((await call(owner, 'POST', `/households/${household.id}/invites`, {}, household.id)).statusCode).toBe(404);
  });

  it('lets the owner remove another member; removed member then sees 404', async () => {
    const { owner, member, household } = await pair('remove');
    const removed = await del(owner, household.id, member.id);
    expect(removed.statusCode).toBe(204);
    expect(removed.body).toBe('');
    for (const url of [`/households/${household.id}/members`]) {
      const res = await call(member, 'GET', url, undefined, household.id);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe(ERROR_CODES.NOT_FOUND);
    }
    const [owned] = await db.select().from(memberships).where(and(eq(memberships.householdId, household.id), eq(memberships.userId, owner.id)));
    expect(owned).toMatchObject({ isOwner: true, leftAt: null });
  });

  it('refuses invites created before the removal, but accepts a newer one', async () => {
    const { owner, member, household, token } = await pair('removed-rejoin');
    clock = new Date(clock.getTime() + 60_000);
    expect((await del(owner, household.id, member.id)).statusCode).toBe(204);
    clock = new Date(clock.getTime() + 60_000);
    for (const res of [await call(member, 'GET', `/invites/${token}`), await join(member, token)]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('邀请已失效');
    }
    expect((await call(member, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(404);

    const fresh = await invite(owner, household.id);
    expect((await call(member, 'GET', `/invites/${fresh.token}`)).json<InvitePreview>().isMember).toBe(false);
    const back = await join(member, fresh.token);
    expect(back.statusCode).toBe(200);
    // The old invite still works for people who were never removed.
    expect((await join(await login('removed-rejoin-new'), token)).statusCode).toBe(200);
  });

  it('forbids non-owners from removing others and hides unknown targets', async () => {
    const { owner, member, household } = await pair('forbid');
    const third = await login('forbid-third');
    const { token } = await invite(owner, household.id);
    await join(third, token);
    const forbidden = await del(member, household.id, third.id);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe(ERROR_CODES.FORBIDDEN);
    const stranger = await login('forbid-stranger');
    expect((await del(owner, household.id, stranger.id)).statusCode).toBe(404);
    expect((await del(owner, household.id, 'not-a-uuid')).statusCode).toBe(404);
    expect((await call(third, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(200);
  });

  it('refuses leaving or removal while the member is responsible for meals', async () => {
    const { owner, member, household } = await pair('duty');
    busy.add(member.id);
    expect((await del(member, household.id, member.id)).statusCode).toBe(409);
    expect((await del(owner, household.id, member.id)).statusCode).toBe(409);
    expect((await call(member, 'GET', `/households/${household.id}/members`, undefined, household.id)).statusCode).toBe(200);
    busy.clear();
    expect((await del(owner, household.id, member.id)).statusCode).toBe(204);
  });

  it('serializes a join racing the last member leaving: either joined and open, or closed and refused', async () => {
    // eight rounds make both interleavings likely; each round must be consistent on its own
    for (let round = 0; round < 8; round++) {
      const owner = await login(`race-owner-${round}`);
      const household = await createHousehold(owner);
      const { token } = await invite(owner, household.id);
      const guest = await login(`race-guest-${round}`);
      const [left, joined] = await Promise.all([del(owner, household.id, owner.id), join(guest, token)]);
      expect(left.statusCode).toBe(204);
      expect([200, 404]).toContain(joined.statusCode);
      const [row] = await db.select().from(households).where(eq(households.id, household.id));
      const active = await db.select().from(memberships).where(and(eq(memberships.householdId, household.id), isNull(memberships.leftAt)));
      if (joined.statusCode === 200) {
        expect(row!.closedAt).toBeNull();
        expect(active).toEqual([expect.objectContaining({ userId: guest.id, isOwner: true })]);
        expect(joined.json()).toMatchObject({ id: household.id });
      } else {
        expect(joined.statusCode).toBe(404);
        expect(row!.closedAt).not.toBeNull();
        expect(active).toHaveLength(0);
        expect(await db.select().from(invites).where(eq(invites.householdId, household.id))).toHaveLength(0);
      }
    }
  });

  it('keeps exactly one owner when owner leaves while others join concurrently', async () => {
    const owner = await login('own-race');
    const household = await createHousehold(owner);
    const { token } = await invite(owner, household.id);
    const guests = await Promise.all(['a', 'b', 'c'].map(n => login(`own-race-${n}`)));
    const results = await Promise.all([del(owner, household.id, owner.id), ...guests.map(g => join(g, token))]);
    expect(results[0]!.statusCode).toBe(204);
    const active = await db.select().from(memberships).where(and(eq(memberships.householdId, household.id), isNull(memberships.leftAt)));
    const [row] = await db.select().from(households).where(eq(households.id, household.id));
    if (active.length === 0) {
      expect(row!.closedAt).not.toBeNull();
    } else {
      expect(row!.closedAt).toBeNull();
      expect(active.filter(m => m.isOwner)).toHaveLength(1);
    }
  });
});
