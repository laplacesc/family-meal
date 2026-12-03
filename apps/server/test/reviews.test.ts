import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { HouseholdSummary, LoginResponse, Review } from '@family-meal/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { dishes, meals, orderItems } from '../src/db/schema';
import { registerHouseholdRoutes } from '../src/households/routes';
import { dishRatings } from '../src/reviews/aggregates';
import { registerReviewRoutes } from '../src/reviews/routes';
import { testDb } from './fixtures/database';
import { FakeContentChecker, FakeObjectStorage, FakeWechatAuth } from './fixtures/providers';

const { db } = testDb();

let app: FastifyInstance;
let checker: FakeContentChecker;
let clock: Date;

beforeEach(() => {
  checker = new FakeContentChecker();
  clock = new Date('2026-03-01T08:00:00Z');
  app = buildApp();
  const access = registerHouseholdRoutes(app, {
    db,
    auth: new FakeWechatAuth(),
    checker,
    storage: new FakeObjectStorage(),
    now: () => clock,
    hasActiveMeals: () => Promise.resolve(false),
  });
  registerReviewRoutes(app, { db, checker, access, now: () => clock });
});
afterEach(() => app.close());

interface Member {
  token: string;
  id: string;
}

let codes = 0;
async function login(): Promise<Member> {
  codes += 1;
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { code: `review-${codes}` } });
  const body = res.json<LoginResponse>();
  return { token: body.token, id: body.user.id };
}

const call = (who: Member, householdId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${who.token}`, 'x-household-id': householdId } });

/** A household with cook `owner` and a second member, one dish and one served dinner. */
async function setup() {
  const owner = await login();
  const eater = await login();
  const created = await app.inject({
    method: 'POST',
    url: '/households',
    payload: { name: '周家饭桌' },
    headers: { authorization: `Bearer ${owner.token}` },
  });
  const household = created.json<HouseholdSummary>();
  const invite = await call(owner, household.id, 'POST', `/households/${household.id}/invites`);
  const { token } = invite.json<{ token: string }>();
  await app.inject({ method: 'POST', url: `/invites/${token}/join`, headers: { authorization: `Bearer ${eater.token}` } });
  const dishId = randomUUID();
  const mealId = randomUUID();
  await db.insert(dishes).values({ id: dishId, householdId: household.id, authorId: owner.id });
  await db.insert(meals).values({
    id: mealId,
    householdId: household.id,
    date: '2026-03-01',
    slot: 'dinner',
    expectedAt: new Date('2026-03-01T10:30:00Z'),
    status: 'served',
    initiatorId: eater.id,
    cookId: owner.id,
  });
  return { owner, eater, householdId: household.id, dishId, mealId };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function orderItem(s: Setup, orderer: Member, status: 'submitted' | 'accepted' | 'rejected' | 'completed' = 'completed') {
  const id = randomUUID();
  await db.insert(orderItems).values({ id, householdId: s.householdId, mealId: s.mealId, dishId: s.dishId, ordererId: orderer.id, status });
  return id;
}

const review = (s: Setup, who: Member, itemId: string, payload: object) =>
  call(who, s.householdId, 'POST', `/order-items/${itemId}/review`, payload);

describe('submitting a review', () => {
  it('saves rating and text linked to the order item, its meal and dish', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const res = await review(s, s.eater, itemId, { rating: 4, text: '偏咸' });
    expect(res.statusCode).toBe(201);
    expect(res.json<Review>()).toMatchObject({
      dishId: s.dishId,
      orderItemId: itemId,
      author: { id: s.eater.id },
      rating: 4,
      text: '偏咸',
      meal: { id: s.mealId, date: '2026-03-01', slot: 'dinner' },
    });
    expect(checker.texts.at(-1)).toMatchObject({ scene: 2, text: '偏咸' });
  });

  it.each(['submitted', 'accepted', 'rejected'] as const)('rejects a %s order item', async status => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater, status);
    const res = await review(s, s.eater, itemId, { rating: 5 });
    expect(res.statusCode).toBe(409);
  });

  it("rejects reviewing someone else's order item", async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const res = await review(s, s.owner, itemId, { rating: 5 });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a second review of the same order item and points to editing', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    expect((await review(s, s.eater, itemId, { rating: 5 })).statusCode).toBe(201);
    const again = await review(s, s.eater, itemId, { rating: 3 });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: ERROR_CODES.CONFLICT, message: '已评价过，可编辑已有评价' } });
  });

  it('does not save a review whose text fails moderation', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const res = await review(s, s.eater, itemId, { rating: 2, text: '违规内容' });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: ERROR_CODES.CONTENT_REJECTED } });
    expect((await call(s.eater, s.householdId, 'GET', `/dishes/${s.dishId}/reviews`)).json()).toEqual({ reviews: [] });
  });

  it('rejects ratings outside 1 to 5', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    expect((await review(s, s.eater, itemId, { rating: 0 })).statusCode).toBe(422);
    expect((await review(s, s.eater, itemId, { rating: 6 })).statusCode).toBe(422);
  });

  it('hides order items of other households', async () => {
    const s = await setup();
    const other = await setup();
    const itemId = await orderItem(other, other.eater);
    const res = await call(other.eater, s.householdId, 'POST', `/order-items/${itemId}/review`, { rating: 5 });
    expect(res.statusCode).toBe(404);
  });
});

describe('editing and deleting', () => {
  it('re-checks edited text and keeps the old review when it fails', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const created = (await review(s, s.eater, itemId, { rating: 4, text: '偏咸' })).json<Review>();
    clock = new Date('2026-03-02T08:00:00Z');
    const rejected = await call(s.eater, s.householdId, 'PUT', `/reviews/${created.id}`, { rating: 1, text: '违规' });
    expect(rejected.statusCode).toBe(422);
    const edited = await call(s.eater, s.householdId, 'PUT', `/reviews/${created.id}`, { rating: 5, text: '这次刚好' });
    expect(edited.statusCode).toBe(200);
    expect(edited.json<Review>()).toMatchObject({ rating: 5, text: '这次刚好', updatedAt: '2026-03-02T08:00:00.000Z' });
  });

  it('lets only the author edit or delete', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const created = (await review(s, s.eater, itemId, { rating: 4 })).json<Review>();
    expect((await call(s.owner, s.householdId, 'PUT', `/reviews/${created.id}`, { rating: 1 })).statusCode).toBe(403);
    expect((await call(s.owner, s.householdId, 'DELETE', `/reviews/${created.id}`)).statusCode).toBe(403);
  });

  it('removes a deleted review from the list and the rating', async () => {
    const s = await setup();
    const itemId = await orderItem(s, s.eater);
    const created = (await review(s, s.eater, itemId, { rating: 4 })).json<Review>();
    expect((await call(s.eater, s.householdId, 'DELETE', `/reviews/${created.id}`)).statusCode).toBe(204);
    expect((await call(s.eater, s.householdId, 'GET', `/dishes/${s.dishId}/reviews`)).json()).toEqual({ reviews: [] });
    expect((await dishRatings(db, s.householdId, [s.dishId])).has(s.dishId)).toBe(false);
  });
});

describe('rating and review list', () => {
  it('averages 5, 4, 4 to 4.3 over 3 reviews', async () => {
    const s = await setup();
    for (const rating of [5, 4, 4]) {
      const itemId = await orderItem(s, s.eater);
      expect((await review(s, s.eater, itemId, { rating })).statusCode).toBe(201);
    }
    expect((await dishRatings(db, s.householdId, [s.dishId])).get(s.dishId)).toEqual({ average: 4.3, count: 3 });
  });

  it('lists reviews newest first with the meal date and slot', async () => {
    const s = await setup();
    const first = await orderItem(s, s.eater);
    const second = await orderItem(s, s.owner);
    await review(s, s.eater, first, { rating: 3, text: '偏咸' });
    clock = new Date('2026-03-01T12:00:00Z');
    await review(s, s.owner, second, { rating: 5 });
    const res = await call(s.eater, s.householdId, 'GET', `/dishes/${s.dishId}/reviews`);
    const list = res.json<{ reviews: Review[] }>().reviews;
    expect(list.map(r => r.orderItemId)).toEqual([second, first]);
    expect(list[1]).toMatchObject({ text: '偏咸', meal: { date: '2026-03-01', slot: 'dinner' } });
  });
});
