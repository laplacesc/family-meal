import { ERROR_CODES } from '@family-meal/shared';
import type {
  HomeSummaryResponse, HouseholdSummary, LoginResponse, MealDetail, MealListResponse, MealView, OrderItemView, PrepList,
} from '@family-meal/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { dishes, dishRevisions, meals, notificationOutbox, orderItems } from '../src/db/schema';
import { registerHouseholdRoutes } from '../src/households/routes';
import { expirePendingMeals, hasActiveMeals, registerMealRoutes } from '../src/meals/routes';
import { testDb } from './fixtures/database';
import { FakeContentChecker, FakeObjectStorage, FakeWechatAuth } from './fixtures/providers';

const { db } = testDb();

// 2026-03-01 16:00 in Asia/Shanghai: lunch (12:00) is already past, dinner (18:30) is not.
const START = new Date('2026-03-01T08:00:00Z');
const DATE = '2026-03-01';

let app: FastifyInstance;
let checker: FakeContentChecker;
let clock: Date;

beforeEach(() => {
  checker = new FakeContentChecker();
  clock = new Date(START);
  app = buildApp();
  const access = registerHouseholdRoutes(app, {
    db,
    auth: new FakeWechatAuth(),
    checker,
    storage: new FakeObjectStorage(),
    now: () => clock,
    hasActiveMeals,
  });
  registerMealRoutes(app, { db, checker, storage: new FakeObjectStorage(), access, now: () => clock });
});
afterEach(() => app.close());

interface Member {
  token: string;
  id: string;
}

let codes = 0;
async function login(): Promise<Member> {
  codes += 1;
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { code: `meal-${codes}` } });
  const body = res.json<LoginResponse>();
  return { token: body.token, id: body.user.id };
}

const call = (who: Member, householdId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${who.token}`, 'x-household-id': householdId } });

async function insertDish(householdId: string, authorId: string, name: string, listing: 'listed' | 'unlisted' = 'listed') {
  const dishId = crypto.randomUUID();
  const revisionId = crypto.randomUUID();
  await db.insert(dishes).values({ id: dishId, householdId, authorId, listing });
  await db.insert(dishRevisions).values({ id: revisionId, householdId, dishId, name, ingredients: [], steps: [], status: 'approved' });
  await db.update(dishes).set({ publishedRevisionId: revisionId, latestRevisionId: revisionId }).where(eq(dishes.id, dishId));
  return dishId;
}

/** Household with cooks `chef` and `chef2`, plain members `mom` and `kid`, and dishes 红烧肉 / 番茄蛋汤 / 旧菜. */
async function setup() {
  const [chef, chef2, mom, kid] = [await login(), await login(), await login(), await login()] as [Member, Member, Member, Member];
  const created = await app.inject({
    method: 'POST',
    url: '/households',
    payload: { name: '周家饭桌' },
    headers: { authorization: `Bearer ${chef.token}` },
  });
  const householdId = created.json<HouseholdSummary>().id;
  const invite = await call(chef, householdId, 'POST', `/households/${householdId}/invites`);
  const { token } = invite.json<{ token: string }>();
  for (const member of [chef2, mom, kid]) {
    await app.inject({ method: 'POST', url: `/invites/${token}/join`, headers: { authorization: `Bearer ${member.token}` } });
  }
  for (const cook of [chef, chef2]) await call(cook, householdId, 'PUT', `/households/${householdId}/cook`, { isCook: true });
  return {
    chef, chef2, mom, kid, householdId,
    pork: await insertDish(householdId, chef.id, '红烧肉'),
    soup: await insertDish(householdId, chef.id, '番茄蛋汤'),
    retired: await insertDish(householdId, chef.id, '旧菜', 'unlisted'),
  };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const initiate = (who: Member, ctx: Ctx, body: object = { date: DATE, slot: 'dinner' }) => call(who, ctx.householdId, 'POST', '/meals', body);
const addItem = (who: Member, ctx: Ctx, mealId: string, dishId: string, note?: string) =>
  call(who, ctx.householdId, 'POST', `/meals/${mealId}/items`, { dishId, note });
const act = (who: Member, ctx: Ctx, mealId: string, path: string, payload?: object) =>
  call(who, ctx.householdId, 'POST', `/meals/${mealId}/${path}`, payload);
const outbox = (userId: string, templateType: typeof notificationOutbox.$inferSelect.templateType) =>
  db.select().from(notificationOutbox).where(and(eq(notificationOutbox.userId, userId), eq(notificationOutbox.templateType, templateType)));

async function openMeal(ctx: Ctx) {
  const res = await call(ctx.chef, ctx.householdId, 'POST', '/meals/open', { date: DATE, slot: 'dinner' });
  expect(res.statusCode).toBe(201);
  return res.json<MealView>();
}

describe('initiating and claiming', () => {
  it('merges a duplicate initiation onto the active meal and uses the slot default time', async () => {
    const ctx = await setup();
    const first = await initiate(ctx.mom, ctx);
    const second = await initiate(ctx.kid, ctx);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    const meal = first.json<MealView>();
    expect(second.json<MealView>().id).toBe(meal.id);
    expect(meal).toMatchObject({ status: 'pending_claim', initiatorId: ctx.mom.id, cookId: null });
    expect(meal.expectedAt).toBe('2026-03-01T10:30:00.000Z');
  });

  it('rejects a time that is already past', async () => {
    const ctx = await setup();
    const res = await initiate(ctx.mom, ctx, { date: DATE, slot: 'lunch' });
    expect(res.statusCode).toBe(422);
    expect((await initiate(ctx.mom, ctx, { date: DATE, slot: 'dinner', time: '15:00' })).statusCode).toBe(422);
  });

  it('lets a cook open an empty slot, and treats opening a pending meal as claiming it', async () => {
    const ctx = await setup();
    const opened = await openMeal(ctx);
    expect(opened).toMatchObject({ status: 'open', cookId: ctx.chef.id });
    expect((await call(ctx.mom, ctx.householdId, 'POST', '/meals/open', { date: DATE, slot: 'breakfast' })).statusCode).toBe(403);

    const pending = (await initiate(ctx.mom, ctx, { date: '2026-03-02', slot: 'dinner' })).json<MealView>();
    const taken = await call(ctx.chef2, ctx.householdId, 'POST', '/meals/open', { date: '2026-03-02', slot: 'dinner' });
    expect(taken.statusCode).toBe(200);
    expect(taken.json<MealView>()).toMatchObject({ id: pending.id, status: 'open', cookId: ctx.chef2.id });
    expect(await outbox(ctx.mom.id, 'meal_claimed')).toHaveLength(1);
  });

  it('lets exactly one of two concurrent claims win and keeps non-cooks out', async () => {
    const ctx = await setup();
    const meal = (await initiate(ctx.mom, ctx)).json<MealView>();
    expect((await act(ctx.kid, ctx, meal.id, 'claim')).statusCode).toBe(403);
    const results = await Promise.all([act(ctx.chef, ctx, meal.id, 'claim'), act(ctx.chef2, ctx, meal.id, 'claim')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const detail = (await call(ctx.mom, ctx.householdId, 'GET', `/meals/${meal.id}`)).json<MealDetail>();
    expect(detail.status).toBe('open');
    expect(detail.cookId).toBe(results.find((r) => r.statusCode === 200)!.json<MealView>().cookId);
  });

  it('expires an unclaimed meal at its time, voids items, notifies, and frees the slot', async () => {
    const ctx = await setup();
    const meal = (await initiate(ctx.mom, ctx)).json<MealView>();
    await addItem(ctx.kid, ctx, meal.id, ctx.pork);
    clock = new Date('2026-03-01T10:31:00Z');
    expect(await expirePendingMeals(db, clock)).toBeGreaterThanOrEqual(1);
    const detail = (await call(ctx.mom, ctx.householdId, 'GET', `/meals/${meal.id}`)).json<MealDetail>();
    expect(detail.status).toBe('expired');
    expect(detail.items.map((i) => i.status)).toEqual(['void']);
    expect(await outbox(ctx.mom.id, 'meal_cancelled')).toHaveLength(1);
    expect(await outbox(ctx.kid.id, 'meal_cancelled')).toHaveLength(1);
    clock = new Date('2026-03-02T08:00:00Z');
    expect((await initiate(ctx.mom, ctx, { date: '2026-03-02', slot: 'dinner' })).statusCode).toBe(201);
  });

  it('only lets the initiator withdraw, and not once someone else has ordered', async () => {
    const ctx = await setup();
    const meal = (await initiate(ctx.mom, ctx)).json<MealView>();
    expect((await act(ctx.kid, ctx, meal.id, 'withdraw')).statusCode).toBe(403);
    await addItem(ctx.kid, ctx, meal.id, ctx.pork);
    expect((await act(ctx.mom, ctx, meal.id, 'withdraw')).statusCode).toBe(409);
    const other = (await initiate(ctx.mom, ctx, { date: '2026-03-03', slot: 'dinner' })).json<MealView>();
    expect((await act(ctx.mom, ctx, other.id, 'withdraw')).json<MealView>().status).toBe('cancelled');
  });
});

describe('a pending meal past its time before the tick has run', () => {
  const PAST_DINNER = new Date('2026-03-01T10:31:00Z');

  /** A pending dinner with one order, then the clock moves past 18:30 without any tick. */
  async function overdue() {
    const ctx = await setup();
    const meal = (await initiate(ctx.mom, ctx)).json<MealView>();
    await addItem(ctx.kid, ctx, meal.id, ctx.pork);
    clock = PAST_DINNER;
    return { ctx, meal };
  }

  it('reads as expired and as history from every endpoint', async () => {
    const { ctx, meal } = await overdue();
    const list = (await call(ctx.mom, ctx.householdId, 'GET', '/meals')).json<MealListResponse>();
    expect(list.meals).toEqual([expect.objectContaining({ id: meal.id, status: 'expired' })]);
    const home = (await call(ctx.mom, ctx.householdId, 'GET', '/meals/home')).json<HomeSummaryResponse>();
    expect(home.next).toBeNull();
    expect(home.cooking).toEqual([]);
    const detail = (await call(ctx.mom, ctx.householdId, 'GET', `/meals/${meal.id}`)).json<MealDetail>();
    expect(detail.status).toBe('expired');
    // Nothing was written: the stored row is still pending until a tick lands.
    const [row] = await db.select().from(meals).where(eq(meals.id, meal.id));
    expect(row!.status).toBe('pending_claim');
  });

  it('keeps a still-future pending meal and an open meal upcoming next to the overdue one', async () => {
    const { ctx, meal } = await overdue();
    const later = (await initiate(ctx.mom, ctx, { date: '2026-03-02', slot: 'dinner' })).json<MealView>();
    const list = (await call(ctx.mom, ctx.householdId, 'GET', '/meals')).json<MealListResponse>();
    expect(list.meals.map(m => [m.id, m.status])).toEqual([[later.id, 'pending_claim'], [meal.id, 'expired']]);
    const home = (await call(ctx.mom, ctx.householdId, 'GET', '/meals/home')).json<HomeSummaryResponse>();
    expect(home.next).toMatchObject({ id: later.id });
  });

  it('refuses to claim, order into or withdraw it', async () => {
    const { ctx, meal } = await overdue();
    expect((await act(ctx.chef, ctx, meal.id, 'claim')).statusCode).toBe(409);
    expect((await addItem(ctx.mom, ctx, meal.id, ctx.soup)).statusCode).toBe(409);
    expect((await act(ctx.mom, ctx, meal.id, 'withdraw')).statusCode).toBe(409);
    const open = await call(ctx.chef, ctx.householdId, 'POST', '/meals/open', { date: DATE, slot: 'dinner' });
    expect([open.statusCode, open.json().error?.code]).toEqual([422, ERROR_CODES.VALIDATION_FAILED]);
  });

  it('frees the slot for a new meal, which writes the old one down as expired', async () => {
    const { ctx, meal } = await overdue();
    // Keeps the old one expired and creates a later one for the same slot.
    const fresh = await initiate(ctx.mom, ctx, { date: DATE, slot: 'dinner', time: '21:00' });
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json<MealView>().id).not.toBe(meal.id);
    const [old] = await db.select().from(meals).where(eq(meals.id, meal.id));
    expect(old!.status).toBe('expired');
  });

  it('delivers the expiry notification only once a tick runs, and only once', async () => {
    const { ctx } = await overdue();
    expect(await outbox(ctx.mom.id, 'meal_cancelled')).toHaveLength(0);
    expect(await expirePendingMeals(db, PAST_DINNER)).toBeGreaterThanOrEqual(1);
    expect(await expirePendingMeals(db, PAST_DINNER)).toBe(0);
    expect(await outbox(ctx.mom.id, 'meal_cancelled')).toHaveLength(1);
    expect(await outbox(ctx.kid.id, 'meal_cancelled')).toHaveLength(1);
  });
});

describe('ordering', () => {
  it('rejects unlisted dishes, unknown dishes, flagged notes, and withdrawing someone else\'s item', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    expect((await addItem(ctx.mom, ctx, meal.id, ctx.retired)).statusCode).toBe(409);
    expect((await addItem(ctx.mom, ctx, meal.id, crypto.randomUUID())).statusCode).toBe(404);
    const flagged = await addItem(ctx.mom, ctx, meal.id, ctx.pork, '违规备注');
    expect(flagged.statusCode).toBe(422);
    expect(flagged.json().error.code).toBe(ERROR_CODES.CONTENT_REJECTED);
    const item = (await addItem(ctx.mom, ctx, meal.id, ctx.pork, '少放糖')).json<OrderItemView>();
    expect(item).toMatchObject({ status: 'submitted', note: '少放糖', dishName: '红烧肉' });
    expect((await act(ctx.kid, ctx, meal.id, `items/${item.id}/withdraw`)).statusCode).toBe(403);
    const withdrawn = await act(ctx.mom, ctx, meal.id, `items/${item.id}/withdraw`);
    expect(withdrawn.json<OrderItemView>().status).toBe('withdrawn');
  });

  it('refuses new items once the meal is locked', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    expect((await act(ctx.chef, ctx, meal.id, 'lock')).statusCode).toBe(200);
    const res = await addItem(ctx.mom, ctx, meal.id, ctx.pork);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(ERROR_CODES.MEAL_LOCKED);
  });
});

describe('responsible cook operations', () => {
  it('serves a full flow: reject notifies with reason, lock lists pending, serve completes accepted items, prep sums portions', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    const pork1 = (await addItem(ctx.mom, ctx, meal.id, ctx.pork, '不要辣')).json<OrderItemView>();
    const pork2 = (await addItem(ctx.kid, ctx, meal.id, ctx.pork)).json<OrderItemView>();
    const soup = (await addItem(ctx.kid, ctx, meal.id, ctx.soup)).json<OrderItemView>();

    expect((await act(ctx.chef2, ctx, meal.id, `items/${pork1.id}/accept`)).json().error.code).toBe(ERROR_CODES.NOT_MEAL_COOK);
    expect((await act(ctx.mom, ctx, meal.id, 'lock')).statusCode).toBe(403);

    await act(ctx.chef, ctx, meal.id, `items/${pork1.id}/accept`);
    expect((await act(ctx.chef, ctx, meal.id, `items/${soup.id}/reject`, {})).statusCode).toBe(422);
    const rejected = await act(ctx.chef, ctx, meal.id, `items/${soup.id}/reject`, { reason: '没有番茄了' });
    expect(rejected.json<OrderItemView>()).toMatchObject({ status: 'rejected', rejectReason: '没有番茄了' });
    const notice = await outbox(ctx.kid.id, 'order_rejected');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.payload).toMatchObject({ dishName: '番茄蛋汤', reason: '没有番茄了' });

    const blocked = await act(ctx.chef, ctx, meal.id, 'lock');
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.details.pendingItems.map((i: { id: string }) => i.id)).toEqual([pork2.id]);

    await act(ctx.chef, ctx, meal.id, `items/${pork2.id}/accept`);
    expect((await act(ctx.chef, ctx, meal.id, 'lock')).json<MealView>().status).toBe('locked');
    expect((await act(ctx.chef, ctx, meal.id, 'unlock')).json<MealView>().status).toBe('open');
    await act(ctx.chef, ctx, meal.id, 'lock');

    const prep = (await call(ctx.chef, ctx.householdId, 'GET', `/meals/${meal.id}/prep`)).json<PrepList>();
    // The rejected soup is not cooked, so it does not appear on the prep list.
    expect(prep.lines.map((l) => l.dishId)).toEqual([ctx.pork]);
    const porkLine = prep.lines.find((l) => l.dishId === ctx.pork)!;
    expect(porkLine.portions).toBe(2);
    expect(porkLine.orders.map((o) => o.note)).toEqual(expect.arrayContaining(['不要辣', null]));
    expect((await call(ctx.mom, ctx.householdId, 'GET', `/meals/${meal.id}/prep`)).statusCode).toBe(403);

    expect((await act(ctx.chef, ctx, meal.id, 'serve')).json<MealView>().status).toBe('served');
    const statuses = await db.select({ id: orderItems.id, status: orderItems.status }).from(orderItems).where(eq(orderItems.mealId, meal.id));
    expect(Object.fromEntries(statuses.map((s) => [s.id, s.status]))).toEqual({
      [pork1.id]: 'completed', [pork2.id]: 'completed', [soup.id]: 'rejected',
    });
    expect(await outbox(ctx.mom.id, 'meal_served')).toHaveLength(1);
    expect(await outbox(ctx.chef.id, 'meal_served')).toHaveLength(0);
    expect((await act(ctx.chef, ctx, meal.id, 'cancel', { reason: '算了' })).statusCode).toBe(409);
  });

  it('changes time for orderers only, within the same day and in the future', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    await addItem(ctx.mom, ctx, meal.id, ctx.pork);
    const put = (who: Member, time: string) => call(who, ctx.householdId, 'PUT', `/meals/${meal.id}/time`, { time });
    expect((await put(ctx.chef, '19:00')).json<MealView>().expectedAt).toBe('2026-03-01T11:00:00.000Z');
    expect((await put(ctx.chef, '15:00')).statusCode).toBe(422);
    expect((await put(ctx.chef2, '20:00')).statusCode).toBe(403);
    expect(await outbox(ctx.mom.id, 'meal_time_changed')).toHaveLength(1);
    expect(await outbox(ctx.chef.id, 'meal_time_changed')).toHaveLength(0);
  });

  it('cancels with a reason, voids items, notifies initiator and orderers, and frees the slot', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    await addItem(ctx.mom, ctx, meal.id, ctx.pork);
    expect((await act(ctx.chef, ctx, meal.id, 'cancel', {})).statusCode).toBe(422);
    const cancelled = await act(ctx.chef, ctx, meal.id, 'cancel', { reason: '临时有事' });
    expect(cancelled.json<MealView>()).toMatchObject({ status: 'cancelled', cancelReason: '临时有事' });
    const [item] = await db.select().from(orderItems).where(eq(orderItems.mealId, meal.id));
    expect(item!.status).toBe('void');
    expect(await outbox(ctx.mom.id, 'meal_cancelled')).toHaveLength(1);
    expect((await initiate(ctx.kid, ctx)).statusCode).toBe(201);
  });
});

describe('cook duty while a meal is being cooked', () => {
  it('blocks turning cook off and leaving the household', async () => {
    const ctx = await setup();
    await openMeal(ctx);
    const off = await call(ctx.chef, ctx.householdId, 'PUT', `/households/${ctx.householdId}/cook`, { isCook: false });
    expect(off.statusCode).toBe(409);
    const leave = await call(ctx.chef, ctx.householdId, 'DELETE', `/households/${ctx.householdId}/members/${ctx.chef.id}`);
    expect(leave.statusCode).toBe(409);
    const idle = await call(ctx.chef2, ctx.householdId, 'PUT', `/households/${ctx.householdId}/cook`, { isCook: false });
    expect(idle.statusCode).toBe(200);
  });
});

describe('listing', () => {
  it('lists upcoming meals ascending before history, and hides other households', async () => {
    const ctx = await setup();
    const later = (await initiate(ctx.mom, ctx, { date: '2026-03-02', slot: 'dinner' })).json<MealView>();
    const sooner = (await initiate(ctx.mom, ctx, { date: DATE, slot: 'dinner' })).json<MealView>();
    await act(ctx.mom, ctx, later.id, 'withdraw');
    const third = (await initiate(ctx.mom, ctx, { date: '2026-03-04', slot: 'dinner' })).json<MealView>();
    const list = (await call(ctx.kid, ctx.householdId, 'GET', '/meals')).json<{ meals: MealView[] }>().meals;
    expect(list.map((m) => m.id)).toEqual([sooner.id, third.id, later.id]);

    const stranger = await login();
    const other = (await app.inject({
      method: 'POST', url: '/households', payload: { name: '别人家' }, headers: { authorization: `Bearer ${stranger.token}` },
    })).json<HouseholdSummary>();
    expect((await call(stranger, other.id, 'GET', `/meals/${sooner.id}`)).statusCode).toBe(404);
  });

  it('pages history newest first while every upcoming meal stays on the first page', async () => {
    const ctx = await setup();
    const upcoming = (await initiate(ctx.mom, ctx, { date: '2026-03-05', slot: 'dinner' })).json<MealView>();
    const past: string[] = [];
    for (const date of ['2026-03-02', '2026-03-03', '2026-03-04']) {
      const meal = (await initiate(ctx.mom, ctx, { date, slot: 'lunch' })).json<MealView>();
      await act(ctx.mom, ctx, meal.id, 'withdraw');
      past.unshift(meal.id);
    }
    const page = async (query: string) => {
      const res = await call(ctx.kid, ctx.householdId, 'GET', `/meals${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<MealListResponse>();
    };
    const first = await page('?limit=2');
    expect(first.meals.map(m => m.id)).toEqual([upcoming.id, past[0], past[1]]);
    const second = await page(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second).toEqual({ meals: [expect.objectContaining({ id: past[2] })], nextCursor: null });
    const bad = await call(ctx.kid, ctx.householdId, 'GET', '/meals?cursor=bm9wZQ');
    expect(bad.statusCode).toBe(422);
  });

  it('summarizes home per caller: own rejections survive serving, others\' and other households\' stay hidden', async () => {
    const ctx = await setup();
    const meal = await openMeal(ctx);
    const mine = (await addItem(ctx.mom, ctx, meal.id, ctx.soup)).json<OrderItemView>();
    const theirs = (await addItem(ctx.kid, ctx, meal.id, ctx.soup)).json<OrderItemView>();
    const kept = (await addItem(ctx.mom, ctx, meal.id, ctx.pork)).json<OrderItemView>();
    await act(ctx.chef, ctx, meal.id, `items/${mine.id}/reject`, { reason: '没有番茄了' });
    await act(ctx.chef, ctx, meal.id, `items/${theirs.id}/reject`, { reason: '汤做多了' });
    await act(ctx.chef, ctx, meal.id, `items/${kept.id}/accept`);
    const home = async (who: Member, householdId = ctx.householdId) => {
      const res = await call(who, householdId, 'GET', '/meals/home');
      expect(res.statusCode, res.body).toBe(200);
      return res.json<HomeSummaryResponse>();
    };

    const cooking = await home(ctx.chef);
    expect(cooking.next).toMatchObject({ id: meal.id, dishCount: 1 });
    expect(cooking.cooking.map(m => m.id)).toEqual([meal.id]);
    expect(cooking.listedDishCount).toBe(2);
    expect((await home(ctx.chef2)).cooking).toEqual([]);

    await act(ctx.chef, ctx, meal.id, 'lock');
    await act(ctx.chef, ctx, meal.id, 'serve');
    const served = await home(ctx.mom);
    expect(served.next).toBeNull();
    expect(served.cooking).toEqual([]);
    expect(served.rejected).toEqual([{
      id: mine.id, dishName: '番茄蛋汤', rejectReason: '没有番茄了', meal: expect.objectContaining({ id: meal.id, status: 'served' }),
    }]);
    expect((await home(ctx.kid)).rejected.map(r => r.id)).toEqual([theirs.id]);

    const stranger = await login();
    const other = (await app.inject({
      method: 'POST', url: '/households', payload: { name: '别人家' }, headers: { authorization: `Bearer ${stranger.token}` },
    })).json<HouseholdSummary>();
    expect(await home(stranger, other.id)).toEqual({ next: null, cooking: [], rejected: [], listedDishCount: 0 });
    expect((await call(stranger, ctx.householdId, 'GET', '/meals/home')).statusCode).toBe(404);
  });
});
