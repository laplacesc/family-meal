import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { HouseholdSummary, LoginResponse, MealView, NotificationType } from '@family-meal/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { dishes, dishRevisions, meals, notificationOutbox, subscriptionGrants } from '../src/db/schema';
import { registerHouseholdRoutes } from '../src/households/routes';
import { expirePendingMeals, hasActiveMeals, registerMealRoutes } from '../src/meals/routes';
import { sendOutboxJob } from '../src/notifications/outbox';
import { parseTemplateFields } from '../src/notifications/template-fields';
import { createScheduler } from '../src/scheduler';
import type { Scheduler } from '../src/scheduler';
import { OUTBOX_JOB, registerNotificationFlush, registerSchedulerRoutes } from '../src/scheduler/routes';
import type { NotificationFlush } from '../src/scheduler/routes';
import { testDb } from './fixtures/database';
import { FakeContentChecker, FakeObjectStorage, FakeSubscribeSender, FakeWechatAuth } from './fixtures/providers';

const { db, pool } = testDb();

const templates: Record<NotificationType, string> = {
  order_rejected: 'tpl-rejected', meal_time_changed: 'tpl-time', meal_cancelled: 'tpl-cancelled',
  meal_served: 'tpl-served', meal_claimed: 'tpl-claimed',
};
const fields = parseTemplateFields(JSON.stringify({
  order_rejected: { thing1: 'dishName', thing2: 'reason' }, meal_time_changed: { time1: 'mealTime' },
  meal_cancelled: { thing1: 'mealName' }, meal_served: { thing1: 'mealName' }, meal_claimed: { time1: 'mealTime' },
}));

// 2026-03-01 16:00 in Asia/Shanghai; dinner (18:30) is still ahead.
const START = new Date('2026-03-01T08:00:00Z');
const AFTER_DINNER = new Date('2026-03-01T10:31:00Z');

let app: FastifyInstance;
let clock: Date;
let sender: FakeSubscribeSender;
let scheduler: Scheduler;
let flush: NotificationFlush;
let tickRuns: string[];
/** Holds the outbox job open until released; `outboxEntered` resolves once a tick is inside it. */
let outboxLock: Promise<void> | undefined;
let outboxEntered: () => void = () => {};

beforeEach(() => {
  clock = new Date(START);
  sender = new FakeSubscribeSender();
  tickRuns = [];
  outboxLock = undefined;
  const checker = new FakeContentChecker();
  const now = () => clock;
  scheduler = createScheduler({
    db,
    lockName: `test:${randomUUID()}`,
    minIntervalMs: 5 * 60_000,
    jobs: [
      { name: `expire-${randomUUID()}`, run: at => expirePendingMeals(db, at).then(() => { tickRuns.push('expire'); }) },
      {
        name: OUTBOX_JOB,
        run: async at => {
          outboxEntered();
          await outboxLock;
          await sendOutboxJob({ db, sender, templates, fields, now: at });
          tickRuns.push('outbox');
        },
      },
    ],
  });
  app = buildApp();
  flush = registerNotificationFlush(app, { scheduler, now });
  const access = registerHouseholdRoutes(app, {
    db, auth: new FakeWechatAuth(), checker, storage: new FakeObjectStorage(), now, hasActiveMeals,
  });
  registerSchedulerRoutes(app, { db, scheduler, access, now });
  registerMealRoutes(app, { db, checker, storage: new FakeObjectStorage(), access, now });
});
afterEach(async () => {
  await flush.settled();
  await app.close();
});

interface Member { token: string; id: string; openid: string }
let codes = 0;
async function login(): Promise<Member> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { code: `wake-${++codes}` } });
  const body = res.json<LoginResponse>();
  return { token: body.token, id: body.user.id, openid: `openid-wake-${codes}` };
}
const call = (who: Member, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, extra: Record<string, string> = {}, householdId?: string) =>
  app.inject({
    method, url, payload,
    headers: { authorization: `Bearer ${who.token}`, ...(householdId ? { 'x-household-id': householdId } : {}), ...extra },
  });

async function household() {
  const [chef, mom] = [await login(), await login()] as [Member, Member];
  const created = await app.inject({
    method: 'POST', url: '/households', payload: { name: '周家饭桌' }, headers: { authorization: `Bearer ${chef.token}` },
  });
  const householdId = created.json<HouseholdSummary>().id;
  const { token } = (await call(chef, 'POST', `/households/${householdId}/invites`, undefined, {}, householdId)).json<{ token: string }>();
  await app.inject({ method: 'POST', url: `/invites/${token}/join`, headers: { authorization: `Bearer ${mom.token}` } });
  await call(chef, 'PUT', `/households/${householdId}/cook`, { isCook: true }, {}, householdId);
  const dishId = randomUUID();
  const revisionId = randomUUID();
  await db.insert(dishes).values({ id: dishId, householdId, authorId: chef.id });
  await db.insert(dishRevisions).values({ id: revisionId, householdId, dishId, name: '红烧肉', ingredients: [], steps: [], status: 'approved' });
  await db.update(dishes).set({ publishedRevisionId: revisionId, latestRevisionId: revisionId }).where(eq(dishes.id, dishId));
  return { chef, mom, householdId, dishId };
}
const grant = (userId: string, templateType: NotificationType) =>
  db.insert(subscriptionGrants).values({ userId, templateId: templates[templateType], remaining: 5 });

describe('GET /healthz/db', () => {
  it('answers ok once the database has answered', async () => {
    const res = await app.inject('/healthz/db');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('answers 503 while the database cannot be reached', async () => {
    const broken = buildApp();
    const unreachable = { execute: () => Promise.reject(new Error('resuming')) } as unknown as typeof db;
    const access = registerHouseholdRoutes(broken, {
      db, auth: new FakeWechatAuth(), checker: new FakeContentChecker(), storage: new FakeObjectStorage(),
      now: () => clock, hasActiveMeals,
    });
    registerSchedulerRoutes(broken, { db: unreachable, scheduler, access, now: () => clock });
    try {
      const res = await broken.inject('/healthz/db');
      expect(res.statusCode).toBe(503);
    } finally {
      await broken.close();
    }
  });
});

describe('POST /internal/tick', () => {
  const viaWechat = { 'x-wx-source': 'wx_client' };

  it('refuses callers that did not come through callContainer, and anonymous ones', async () => {
    const { chef } = await household();
    const direct = await call(chef, 'POST', '/internal/tick');
    expect(direct.statusCode).toBe(403);
    expect(direct.json().error.code).toBe(ERROR_CODES.FORBIDDEN);
    const anonymous = await app.inject({ method: 'POST', url: '/internal/tick', headers: viaWechat });
    expect(anonymous.statusCode).toBe(401);
    expect(tickRuns).toEqual([]);
  });

  it('lands an overdue meal: expires it, voids its items and sends the notification in the same wake-up', async () => {
    const { chef, mom, householdId, dishId } = await household();
    await grant(mom.id, 'meal_cancelled');
    const meal = (await call(mom, 'POST', '/meals', { date: '2026-03-01', slot: 'dinner' }, {}, householdId)).json<MealView>();
    await call(mom, 'POST', `/meals/${meal.id}/items`, { dishId }, {}, householdId);
    clock = AFTER_DINNER;

    const res = await call(chef, 'POST', '/internal/tick', undefined, viaWechat);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ran' });
    expect(tickRuns).toEqual(['expire', 'outbox']);
    const [stored] = await db.select().from(meals).where(eq(meals.id, meal.id));
    expect(stored!.status).toBe('expired');
    expect(sender.sent.map(message => [message.openid, message.templateId])).toEqual([[mom.openid, 'tpl-cancelled']]);
  });

  it('does nothing when asked again within five minutes, and works again after', async () => {
    const { chef } = await household();
    expect((await call(chef, 'POST', '/internal/tick', undefined, viaWechat)).json()).toEqual({ status: 'ran' });
    clock = new Date(START.getTime() + 4 * 60_000);
    expect((await call(chef, 'POST', '/internal/tick', undefined, viaWechat)).json()).toEqual({ status: 'throttled' });
    clock = new Date(START.getTime() + 5 * 60_000);
    expect((await call(chef, 'POST', '/internal/tick', undefined, viaWechat)).json()).toEqual({ status: 'ran' });
    expect(tickRuns).toEqual(['expire', 'outbox', 'expire', 'outbox']);
  });

  it('answers "failed" instead of an error when a job throws, so the mini program is never blocked', async () => {
    const failing = createScheduler({
      db, lockName: `test:${randomUUID()}`, jobs: [{ name: `broken-${randomUUID()}`, run: () => Promise.reject(new Error('boom')) }],
    });
    const broken = buildApp();
    const access = registerHouseholdRoutes(broken, {
      db, auth: new FakeWechatAuth(), checker: new FakeContentChecker(), storage: new FakeObjectStorage(),
      now: () => clock, hasActiveMeals,
    });
    registerSchedulerRoutes(broken, { db, scheduler: failing, access, now: () => clock });
    try {
      const { token } = (await broken.inject({ method: 'POST', url: '/auth/login', payload: { code: 'wake-1' } })).json<LoginResponse>();
      const res = await broken.inject({
        method: 'POST', url: '/internal/tick', headers: { authorization: `Bearer ${token}`, ...viaWechat },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'failed' });
    } finally {
      await broken.close();
    }
  });
});

describe('notifications after a user action', () => {
  it('sends a rejection right after the response, without waiting for a tick', async () => {
    const { chef, mom, householdId, dishId } = await household();
    await grant(mom.id, 'order_rejected');
    const open = (await call(chef, 'POST', '/meals/open', { date: '2026-03-01', slot: 'dinner' }, {}, householdId)).json<MealView>();
    const item = (await call(mom, 'POST', `/meals/${open.id}/items`, { dishId }, {}, householdId)).json<{ id: string }>();

    const res = await call(chef, 'POST', `/meals/${open.id}/items/${item.id}/reject`, { reason: '没有五花肉了' }, {}, householdId);
    expect(res.statusCode, res.body).toBe(200);
    await flush.settled();

    expect(sender.sent.map(message => message.templateId)).toEqual(['tpl-rejected']);
    expect(tickRuns).toEqual(['outbox']);
    const rows = await db.select().from(notificationOutbox).where(eq(notificationOutbox.userId, mom.id));
    expect(rows.map(row => row.status)).toEqual(['sent']);
  });

  it('does not send when the action itself failed', async () => {
    const { chef, mom, householdId } = await household();
    await grant(mom.id, 'order_rejected');
    const res = await call(chef, 'POST', `/meals/${randomUUID()}/items/${randomUUID()}/reject`, { reason: 'x' }, {}, householdId);
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    await flush.settled();
    expect(sender.sent).toEqual([]);
    expect(tickRuns).toEqual([]);
  });

  it('keeps the message pending, and does not charge the grant twice, when the send fails; the next tick delivers it', async () => {
    const { chef, mom, householdId, dishId } = await household();
    await grant(mom.id, 'order_rejected');
    const open = (await call(chef, 'POST', '/meals/open', { date: '2026-03-01', slot: 'dinner' }, {}, householdId)).json<MealView>();
    const item = (await call(mom, 'POST', `/meals/${open.id}/items`, { dishId }, {}, householdId)).json<{ id: string }>();
    sender.failNext = 1;

    await call(chef, 'POST', `/meals/${open.id}/items/${item.id}/reject`, { reason: '没有五花肉了' }, {}, householdId);
    await flush.settled();
    const [pending] = await db.select().from(notificationOutbox).where(eq(notificationOutbox.userId, mom.id));
    expect(pending!.status).toBe('pending');

    clock = new Date(START.getTime() + 10 * 60_000);
    expect(await scheduler.runTick(clock)).toBe('ran');
    const [done] = await db.select().from(notificationOutbox).where(eq(notificationOutbox.userId, mom.id));
    expect(done!.status).toBe('sent');
    expect(sender.sent).toHaveLength(1);
    const [remaining] = await db.select().from(subscriptionGrants).where(eq(subscriptionGrants.userId, mom.id));
    expect(remaining!.remaining).toBe(4);
  });

  it('waits for a running tick to finish instead of sending at the same time', async () => {
    const { chef, mom, householdId, dishId } = await household();
    await grant(mom.id, 'order_rejected');
    const open = (await call(chef, 'POST', '/meals/open', { date: '2026-03-01', slot: 'dinner' }, {}, householdId)).json<MealView>();
    const item = (await call(mom, 'POST', `/meals/${open.id}/items`, { dishId }, {}, householdId)).json<{ id: string }>();

    let release!: () => void;
    outboxLock = new Promise<void>(resolve => { release = resolve; });
    const inside = new Promise<void>(resolve => { outboxEntered = resolve; });
    const tick = scheduler.runTick(clock);
    await inside;
    await call(chef, 'POST', `/meals/${open.id}/items/${item.id}/reject`, { reason: '没有五花肉了' }, {}, householdId);
    expect(sender.sent).toEqual([]);
    release();
    await tick;
    await flush.settled();
    expect(sender.sent).toHaveLength(1);
  });
});

it('returns the lock connection to the pool after every tick', async () => {
  // Each tick holds a dedicated connection; a leak would exhaust the pool of 10 within this loop. The base time is
  // far from the other tests' because the throttle row is shared by every scheduler on the database.
  const base = new Date('2031-01-01T00:00:00Z').getTime();
  for (let i = 0; i < 12; i++) {
    expect(await scheduler.runTick(new Date(base + i * 10 * 60_000))).toBe('ran');
  }
  const [rows] = await pool.query('SELECT 1 AS ok');
  expect(rows).toEqual([{ ok: 1 }]);
});
