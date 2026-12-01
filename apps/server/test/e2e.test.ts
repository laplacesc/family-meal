import { createHash } from 'node:crypto';
import type {
  DishCategoryListResponse, DishDetail, HouseholdSummary, InviteCreated, LoginResponse, MealDetail, MealView,
  NotificationType, OrderItemView, Review, UploadTicket,
} from '@family-meal/shared';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { registerDishRoutes } from '../src/dishes/routes';
import { registerWechatEvents } from '../src/dishes/wechat-events';
import { registerHouseholdRoutes } from '../src/households/routes';
import { hasActiveMeals, registerMealRoutes } from '../src/meals/routes';
import { sendOutboxJob } from '../src/notifications/outbox';
import { registerNotificationRoutes } from '../src/notifications/routes';
import { parseTemplateFields } from '../src/notifications/template-fields';
import { registerReviewRoutes } from '../src/reviews/routes';
import { testDb } from './fixtures/database';
import { fakeProviders } from './fixtures/providers';

const { db } = testDb();

it('publishes a moderated dish, serves a claimed meal, reviews the completed order, and sends notifications', async () => {
  const app = buildApp();
  try {
    const providers = fakeProviders();
    const now = () => new Date('2026-03-01T08:00:00Z');
    const deps = { db, ...providers, now };
    const templates: Record<NotificationType, string> = {
      order_rejected: 'rejected', meal_time_changed: 'changed', meal_cancelled: 'cancelled',
      meal_served: 'served', meal_claimed: 'claimed',
    };
    const fields = parseTemplateFields(JSON.stringify({
      order_rejected: { thing1: 'dishName', thing2: 'reason' }, meal_time_changed: { time1: 'mealTime' },
      meal_cancelled: { thing1: 'mealName' }, meal_served: { thing1: 'mealName' }, meal_claimed: { time1: 'mealTime' },
    }));
    const access = registerHouseholdRoutes(app, { ...deps, hasActiveMeals });
    registerDishRoutes(app, { ...deps, access });
    registerWechatEvents(app, { db, token: 'push-token', appid: 'wx-test-app' });
    registerMealRoutes(app, { ...deps, access });
    registerReviewRoutes(app, { ...deps, access });
    registerNotificationRoutes(app, { db, access, templates });

    async function logIn(code: string) {
      const response = await app.inject({ method: 'POST', url: '/auth/login', payload: { code } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<LoginResponse>().token;
    }
    const [cook, member] = await Promise.all([logIn('cook'), logIn('member')]);
    const scope: { householdId?: string } = {};
    async function call(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, status: number, payload?: object) {
      const response = await app.inject({
        method, url, payload,
        headers: { authorization: `Bearer ${token}`, ...(scope.householdId ? { 'x-household-id': scope.householdId } : {}) },
      });
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(status);
      return response;
    }

    const householdId = (await call(cook, 'POST', '/households', 201, { name: '周家饭桌' })).json<HouseholdSummary>().id;
    scope.householdId = householdId;
    const { token } = (await call(cook, 'POST', `/households/${householdId}/invites`, 201)).json<InviteCreated>();
    await call(member, 'POST', `/invites/${token}/join`, 200);
    await call(cook, 'PUT', `/households/${householdId}/cook`, 200, { isCook: true });

    const { categories } = (await call(member, 'GET', '/dish-categories', 200)).json<DishCategoryListResponse>();
    const meat = categories.find(category => category.name === '荤菜')!;
    const { imageId } = (await call(cook, 'POST', '/uploads', 201, { purpose: 'dish', contentType: 'image/jpeg' })).json<UploadTicket>();
    await call(cook, 'POST', `/uploads/${imageId}/complete`, 200);
    const dish = (await call(cook, 'POST', '/dishes', 201, {
      name: '番茄炒蛋', description: '酸甜下饭', imageIds: [imageId], ingredients: [{ name: '番茄' }], steps: [{ text: '翻炒' }],
      categoryId: meat.id,
    })).json<DishDetail>();
    await call(member, 'GET', `/dishes/${dish.id}`, 404);
    const timestamp = '1772352000';
    const nonce = 'notice';
    const signature = createHash('sha1').update(['push-token', timestamp, nonce].sort().join('')).digest('hex');
    const verdict = await app.inject({
      method: 'POST', url: `/wechat/events?signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`,
      payload: {
        MsgType: 'event', Event: 'wxa_media_check', appid: 'wx-test-app', trace_id: providers.checker.images[0]!.traceId,
        version: 2, errcode: 0, result: { suggest: 'pass', label: 100 },
      },
    });
    expect(verdict.body).toBe('success');
    const published = (await call(member, 'GET', `/dishes/${dish.id}`, 200)).json<DishDetail>();
    expect(published).toMatchObject({ status: 'listed', published: { name: '番茄炒蛋' } });

    await call(member, 'POST', '/subscriptions', 204, { accepted: ['meal_claimed', 'order_rejected', 'meal_served'] });
    const meal = (await call(member, 'POST', '/meals', 201, { date: '2026-03-01', slot: 'dinner' })).json<MealView>();
    const mealUrl = `/meals/${meal.id}`;
    await call(cook, 'POST', `${mealUrl}/claim`, 200, { time: '19:00' });
    const add = async (note: string) => (await call(member, 'POST', `${mealUrl}/items`, 201, { dishId: dish.id, note })).json<OrderItemView>();
    const accepted = await add('少盐');
    const rejected = await add('再来一份');
    await call(cook, 'POST', `${mealUrl}/items/${accepted.id}/accept`, 200);
    await call(cook, 'POST', `${mealUrl}/items/${rejected.id}/reject`, 200, { reason: '食材不够' });
    await call(cook, 'POST', `${mealUrl}/lock`, 200);
    await call(cook, 'POST', `${mealUrl}/serve`, 200);
    const detail = (await call(member, 'GET', mealUrl, 200)).json<MealDetail>();
    expect(detail.status).toBe('served');
    expect(detail.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: accepted.id, status: 'completed', coverUrl: expect.stringContaining('signed=1') }),
      expect.objectContaining({ id: rejected.id, status: 'rejected' }),
    ]));

    await call(member, 'POST', `/order-items/${accepted.id}/review`, 201, { rating: 5, text: '好吃' });
    const reviews = (await call(member, 'GET', `/dishes/${dish.id}/reviews`, 200)).json<{ reviews: Review[] }>();
    expect(reviews.reviews).toMatchObject([{ rating: 5, text: '好吃', meal: { id: meal.id } }]);
    const rated = (await call(member, 'GET', '/dishes?sort=rating', 200)).json<{ dishes: DishDetail[] }>();
    expect(rated.dishes).toMatchObject([{ id: dish.id, rating: { average: 5, count: 1 } }]);
    const ordered = (await call(member, 'GET', '/dishes?sort=recentlyOrdered', 200)).json<{ dishes: DishDetail[] }>();
    expect(ordered.dishes).toMatchObject([{ id: dish.id, lastOrderedAt: expect.any(String) }]);

    // Deleting the dish's category leaves the dish, its orders and its reviews as they were.
    await call(cook, 'DELETE', `/dish-categories/${meat.id}?expectedDishCount=1`, 204);
    expect((await call(member, 'GET', `/dishes/${dish.id}`, 200)).json<DishDetail>()).toMatchObject({ status: 'listed', category: null });
    expect((await call(member, 'GET', mealUrl, 200)).json<MealDetail>().items).toEqual(detail.items);
    expect((await call(member, 'GET', `/dishes/${dish.id}/reviews`, 200)).json()).toEqual(reviews);

    await sendOutboxJob({ db, sender: providers.sender, templates, fields, now: now() });
    expect(providers.sender.sent).toEqual([
      ['claimed', { time1: { value: '2026年3月1日 19:00' } }],
      ['rejected', { thing1: { value: '番茄炒蛋' }, thing2: { value: '食材不够' } }],
      ['served', { thing1: { value: '3月1日晚饭' } }],
    ].map(([templateId, data]) => ({ openid: 'openid-member', templateId, data, page: `pages/meal/detail?id=${meal.id}&householdId=${householdId}` })));
  } finally {
    await app.close();
  }
});
