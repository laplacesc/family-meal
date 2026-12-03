import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { LoginResponse, NotificationType } from '@family-meal/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { households, users } from '../src/db/schema';
import { registerHouseholdRoutes } from '../src/households/routes';
import { OUTBOX_BATCH_SIZE, enqueueNotifications, sendOutboxJob } from '../src/notifications/outbox';
import { parseTemplateFields, templateData } from '../src/notifications/template-fields';
import type { TemplateFields } from '../src/notifications/template-fields';
import { MAX_SUBSCRIPTION_GRANTS, registerNotificationRoutes } from '../src/notifications/routes';
import { notificationOutbox, subscriptionGrants } from '../src/notifications/schema';
import { WechatError } from '../src/providers/wechat';
import type { SubscribeMessage, SubscribeSender } from '../src/providers/wechat';
import { FakeObjectStorage, FakeWechatAuth, FakeSubscribeSender } from './fixtures/providers';
import { testDb } from './fixtures/database';

const { db } = testDb();
const NOW = new Date('2026-03-01T08:00:00Z');
const templates: Record<NotificationType, string> = {
  order_rejected: 'tpl-rejected',
  meal_time_changed: 'tpl-time',
  meal_cancelled: 'tpl-cancelled',
  meal_served: 'tpl-served',
  meal_claimed: 'tpl-claimed',
};
const fields: TemplateFields = {
  order_rejected: { thing1: 'dishName', thing2: 'reason', time3: 'mealTime' },
  meal_time_changed: { time1: 'mealTime' },
  meal_cancelled: { thing1: 'mealName', thing2: 'reason' },
  meal_served: { thing1: 'mealName' },
  meal_claimed: { thing1: 'mealName' },
};
const send = (sender: SubscribeSender) => sendOutboxJob({ db, sender, templates, fields, now: NOW });

let app: FastifyInstance;

beforeEach(() => {
  app = buildApp();
  const access = registerHouseholdRoutes(app, {
    db,
    auth: new FakeWechatAuth(),
    checker: { checkText: async () => true },
    storage: new FakeObjectStorage(),
    now: () => NOW,
    hasActiveMeals: async () => false,
  });
  registerNotificationRoutes(app, { db, access, templates });
});
afterEach(() => app.close());

async function login(code: string) {
  const response = await app.inject({ method: 'POST', url: '/auth/login', payload: { code } });
  const body = response.json<LoginResponse>();
  return { id: body.user.id, openid: `openid-${code}`, token: body.token };
}

const subscribe = (token: string | undefined, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/subscriptions',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: payload as object,
  });

const remaining = async (userId: string, type: NotificationType) => {
  const [row] = await db.select().from(subscriptionGrants)
    .where(and(eq(subscriptionGrants.userId, userId), eq(subscriptionGrants.templateId, templates[type])));
  return row?.remaining;
};

async function household() {
  const id = randomUUID();
  await db.insert(households).values({ id, name: 'home' });
  return id;
}

async function newUser() {
  const user = { id: randomUUID(), openid: `openid-${randomUUID()}` };
  await db.insert(users).values(user);
  return user;
}

async function grant(userId: string, type: NotificationType, count: number) {
  await db.insert(subscriptionGrants).values({ userId, templateId: templates[type], remaining: count });
}

async function enqueue(
  householdId: string,
  mealId: string,
  type: NotificationType,
  recipientIds: string[],
  data: Record<string, string> = {},
) {
  await db.transaction(tx => enqueueNotifications(tx, { householdId, mealId, type, recipientIds, data }));
}

const outboxOf = async (userId: string) => {
  const [row] = await db.select().from(notificationOutbox).where(eq(notificationOutbox.userId, userId));
  return row!;
};

describe('POST /subscriptions', () => {
  it('adds one grant per accepted type and accumulates across calls', async () => {
    const user = await login('sub-1');
    const first = await subscribe(user.token, { accepted: ['order_rejected', 'meal_served'] });
    expect(first.statusCode).toBe(204);
    await subscribe(user.token, { accepted: ['order_rejected'] });

    expect(await remaining(user.id, 'order_rejected')).toBe(2);
    expect(await remaining(user.id, 'meal_served')).toBe(1);
    expect(await remaining(user.id, 'meal_claimed')).toBeUndefined();
  });

  it('stops banking grants at the cap', async () => {
    const user = await login('sub-cap');
    await grant(user.id, 'meal_served', MAX_SUBSCRIPTION_GRANTS - 1);
    await subscribe(user.token, { accepted: ['meal_served'] });
    await subscribe(user.token, { accepted: ['meal_served'] });
    expect(await remaining(user.id, 'meal_served')).toBe(MAX_SUBSCRIPTION_GRANTS);
  });

  it('banks one unit for accepted types that share a template', async () => {
    const shared = { ...templates, meal_cancelled: 'tpl-status', meal_served: 'tpl-status', meal_claimed: 'tpl-status' };
    const sharedApp = buildApp();
    const access = registerHouseholdRoutes(sharedApp, {
      db,
      auth: new FakeWechatAuth(),
      checker: { checkText: async () => true },
      storage: new FakeObjectStorage(),
      now: () => NOW,
      hasActiveMeals: async () => false,
    });
    registerNotificationRoutes(sharedApp, { db, access, templates: shared });
    const loginResponse = await sharedApp.inject({ method: 'POST', url: '/auth/login', payload: { code: 'sub-shared' } });
    const { user, token } = loginResponse.json<LoginResponse>();

    const response = await sharedApp.inject({
      method: 'POST',
      url: '/subscriptions',
      headers: { authorization: `Bearer ${token}` },
      payload: { accepted: ['meal_cancelled', 'meal_served'] },
    });
    expect(response.statusCode).toBe(204);

    const rows = await db.select().from(subscriptionGrants)
      .where(and(eq(subscriptionGrants.userId, user.id), eq(subscriptionGrants.templateId, 'tpl-status')));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.remaining).toBe(1);
    await sharedApp.close();
  });

  it('counts a type listed twice in one request once, and accepts an empty list', async () => {
    const user = await login('sub-2');
    await subscribe(user.token, { accepted: ['meal_claimed', 'meal_claimed'] });
    expect(await remaining(user.id, 'meal_claimed')).toBe(1);
    expect((await subscribe(user.token, { accepted: [] })).statusCode).toBe(204);
  });

  it('keeps grants per user', async () => {
    const [alice, bob] = [await login('sub-a'), await login('sub-b')];
    await subscribe(alice.token, { accepted: ['meal_cancelled'] });
    expect(await remaining(bob.id, 'meal_cancelled')).toBeUndefined();
  });

  it('rejects unknown template types and unauthenticated callers', async () => {
    const user = await login('sub-3');
    const bad = await subscribe(user.token, { accepted: ['nope'] });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.code).toBe(ERROR_CODES.VALIDATION_FAILED);
    expect((await subscribe(undefined, { accepted: [] })).statusCode).toBe(401);
  });
});

describe('enqueueNotifications', () => {
  it('writes one pending row per distinct recipient with type, data and the meal detail path', async () => {
    const householdId = await household();
    const mealId = randomUUID();
    const [a, b] = [await newUser(), await newUser()];
    await enqueue(householdId, mealId, 'order_rejected', [a.id, b.id, a.id], { dishName: '红烧肉', reason: '没食材' });

    const rows = await db.select().from(notificationOutbox).where(eq(notificationOutbox.mealId, mealId))
      .orderBy(asc(notificationOutbox.id));
    expect(rows.map(row => row.userId).sort()).toEqual([a.id, b.id].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        householdId,
        templateType: 'order_rejected',
        payload: { dishName: '红烧肉', reason: '没食材' },
        status: 'pending',
        attempts: 0,
        pagePath: `pages/meal/detail?id=${mealId}&householdId=${householdId}`,
      });
    }
  });

  it('does nothing for an empty recipient list', async () => {
    const mealId = randomUUID();
    await enqueue(await household(), mealId, 'meal_served', []);
    expect(await db.select().from(notificationOutbox).where(eq(notificationOutbox.mealId, mealId))).toEqual([]);
  });

  it('is rolled back together with the caller transaction', async () => {
    const householdId = await household();
    const mealId = randomUUID();
    const user = await newUser();
    await expect(db.transaction(async tx => {
      await enqueueNotifications(tx, { householdId, mealId, type: 'meal_served', recipientIds: [user.id], data: {} });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await db.select().from(notificationOutbox).where(eq(notificationOutbox.mealId, mealId))).toEqual([]);
  });
});

describe('sendOutboxJob', () => {
  it('spends one shared template quota across cancel, serve and claim', async () => {
    const shared = { ...templates, meal_cancelled: 'tpl-status', meal_served: 'tpl-status', meal_claimed: 'tpl-status' };
    const sender = new FakeSubscribeSender();
    const householdId = await household();
    const user = await newUser();
    await db.insert(subscriptionGrants).values({ userId: user.id, templateId: 'tpl-status', remaining: 1 });
    for (const type of ['meal_cancelled', 'meal_served', 'meal_claimed'] as const) {
      await enqueue(householdId, randomUUID(), type, [user.id], { mealName: '红烧肉', reason: '没食材' });
    }

    await sendOutboxJob({ db, sender, templates: shared, fields, now: NOW });

    const rows = await db.select().from(notificationOutbox)
      .where(eq(notificationOutbox.userId, user.id)).orderBy(asc(notificationOutbox.id));
    expect(rows.map(row => row.status)).toEqual(['sent', 'skipped', 'skipped']);
    const [left] = await db.select().from(subscriptionGrants)
      .where(and(eq(subscriptionGrants.userId, user.id), eq(subscriptionGrants.templateId, 'tpl-status')));
    expect(left!.remaining).toBe(0);
  });

  it('handles at most one batch per run', async () => {
    const sender = new FakeSubscribeSender();
    const mealId = randomUUID();
    const recipients = Array.from({ length: OUTBOX_BATCH_SIZE + 1 }, () => ({ id: randomUUID(), openid: `openid-${randomUUID()}` }));
    await db.insert(users).values(recipients);
    await enqueue(await household(), mealId, 'meal_served', recipients.map(row => row.id));
    const pending = async () => (await db.select().from(notificationOutbox)
      .where(and(eq(notificationOutbox.mealId, mealId), eq(notificationOutbox.status, 'pending')))).length;

    await send(sender);
    expect(await pending()).toBeGreaterThanOrEqual(1);
    await send(sender);
    await send(sender);
    expect(await pending()).toBe(0);
  });

  it('sends with a grant: template, page, data mapping, grant deducted, row sent', async () => {
    const sender = new FakeSubscribeSender();
    const householdId = await household();
    const mealId = randomUUID();
    const user = await newUser();
    await grant(user.id, 'order_rejected', 2);
    await enqueue(householdId, mealId, 'order_rejected', [user.id],
      { dishName: '红烧肉', reason: '没食材', mealTime: '2026年3月1日 18:30' });

    await send(sender);

    expect(sender.sent).toEqual([{
      openid: user.openid,
      templateId: 'tpl-rejected',
      page: `pages/meal/detail?id=${mealId}&householdId=${householdId}`,
      data: { thing1: { value: '红烧肉' }, thing2: { value: '没食材' }, time3: { value: '2026年3月1日 18:30' } },
    }]);
    expect(await remaining(user.id, 'order_rejected')).toBe(1);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'sent', processedAt: NOW });

    // A sent message is never sent again.
    await send(sender);
    expect(sender.sent).toHaveLength(1);
  });

  it('uses the template of the message type and only the grant of that type', async () => {
    const sender = new FakeSubscribeSender();
    const user = await newUser();
    await grant(user.id, 'meal_served', 1);
    await enqueue(await household(), randomUUID(), 'meal_claimed', [user.id]);
    await send(sender);
    expect(sender.sent).toEqual([]);
    expect(await remaining(user.id, 'meal_served')).toBe(1);
    expect((await outboxOf(user.id)).status).toBe('skipped');
  });

  it('skips without a grant: nothing sent, no retry later, even after a grant arrives', async () => {
    const sender = new FakeSubscribeSender();
    const user = await newUser();
    await enqueue(await household(), randomUUID(), 'meal_time_changed', [user.id], { time: '18:30' });

    await send(sender);
    expect(sender.sent).toEqual([]);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'skipped', processedAt: NOW });

    await grant(user.id, 'meal_time_changed', 1);
    await send(sender);
    expect(sender.sent).toEqual([]);
    expect(await remaining(user.id, 'meal_time_changed')).toBe(1);
  });

  it('uses one grant per message when a user has several queued', async () => {
    const sender = new FakeSubscribeSender();
    const householdId = await household();
    const user = await newUser();
    await grant(user.id, 'meal_served', 1);
    await enqueue(householdId, randomUUID(), 'meal_served', [user.id], { mealName: '3月1日晚餐' });
    await enqueue(householdId, randomUUID(), 'meal_served', [user.id], { mealName: '3月2日晚餐' });

    await send(sender);

    expect(sender.sent).toHaveLength(1);
    const rows = await db.select().from(notificationOutbox).where(eq(notificationOutbox.userId, user.id))
      .orderBy(asc(notificationOutbox.id));
    expect(rows.map(row => row.status)).toEqual(['sent', 'skipped']);
    expect(await remaining(user.id, 'meal_served')).toBe(0);
  });

  it('zeroes the grant when WeChat reports the user refused, and skips the message', async () => {
    const sender = new FakeSubscribeSender();
    const user = await newUser();
    sender.refused.add(user.openid);
    await grant(user.id, 'meal_served', 3);
    await enqueue(await household(), randomUUID(), 'meal_served', [user.id], { mealName: '3月1日晚餐' });

    await send(sender);

    expect(sender.sent).toEqual([]);
    expect(await remaining(user.id, 'meal_served')).toBe(0);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'skipped', processedAt: NOW });
  });

  it('retries retryable failures without spending extra grants and gives up after 3 attempts', async () => {
    const sender = new FakeSubscribeSender();
    sender.failNext = 10;
    const user = await newUser();
    await grant(user.id, 'meal_cancelled', 2);
    await enqueue(await household(), randomUUID(), 'meal_cancelled', [user.id], { mealName: '3月1日晚餐', reason: '取消' });

    await send(sender);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'pending', attempts: 1, grantReserved: true });
    await send(sender);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'pending', attempts: 2 });
    await send(sender);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'failed', attempts: 3, processedAt: NOW });

    sender.failNext = 0;
    await send(sender);
    expect(sender.sent).toEqual([]);
    expect(sender.failNext).toBe(0);
    expect(await remaining(user.id, 'meal_cancelled')).toBe(1);
  });

  it('delivers after a transient failure using the single reserved grant', async () => {
    const sender = new FakeSubscribeSender();
    sender.failNext = 1;
    const user = await newUser();
    await grant(user.id, 'meal_claimed', 1);
    await enqueue(await household(), randomUUID(), 'meal_claimed', [user.id], { mealName: '3月1日晚餐' });

    await send(sender);
    expect(sender.sent).toEqual([]);
    await send(sender);

    expect(sender.sent).toHaveLength(1);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await remaining(user.id, 'meal_claimed')).toBe(0);
  });

  it('marks non-retryable WeChat errors failed immediately', async () => {
    const calls: SubscribeMessage[] = [];
    const sender: SubscribeSender = {
      async send(message) {
        calls.push(message);
        throw new WechatError('subscribe_send', 'errcode 40037', false, 40037);
      },
    };
    const user = await newUser();
    await grant(user.id, 'meal_served', 1);
    await enqueue(await household(), randomUUID(), 'meal_served', [user.id], { mealName: '3月1日晚餐' });

    await send(sender);
    await send(sender);

    expect(calls).toHaveLength(1);
    expect(await outboxOf(user.id)).toMatchObject({ status: 'failed', attempts: 0 });
  });
});

describe('template fields', () => {
  it('truncates free text to the WeChat limit so a long reason does not fail the send', () => {
    const data = templateData({ thing1: 'reason', date2: 'mealDate' },
      { reason: '一二三四五六七八九十一二三四五六七八九十一', mealDate: '2026年3月1日' });
    expect(data).toEqual({ thing1: { value: '一二三四五六七八九十一二三四五六七八九…' }, date2: { value: '2026年3月1日' } });
  });

  it('rejects mappings with unknown keywords, fields an event lacks, or missing events', () => {
    const valid = JSON.stringify(fields);
    expect(parseTemplateFields(valid)).toEqual(fields);
    expect(() => parseTemplateFields(JSON.stringify({ ...fields, meal_served: { foo1: 'mealName' } })))
      .toThrow(/meal_served/);
    expect(() => parseTemplateFields(JSON.stringify({ ...fields, meal_served: { thing1: 'dishName' } })))
      .toThrow(/meal_served/);
    expect(() => parseTemplateFields(JSON.stringify({ ...fields, meal_claimed: undefined }))).toThrow(/meal_claimed/);
    expect(() => parseTemplateFields('{')).toThrow('不是合法 JSON');
  });
});
