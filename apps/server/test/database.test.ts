import { expect, it } from 'vitest';
import { dishes, households, meals, orderItems, users } from '../src/db/schema';
import { testDb } from './fixtures/database';

const { db } = testDb();

it('migrates a clean schema with the family time zone default', async () => {
  const [family] = await db.insert(households).values({ name: '周家饭桌' }).returning();
  expect(family).toMatchObject({ name: '周家饭桌', timezone: 'Asia/Shanghai' });
});

it('rejects an order item that references another household dish', async () => {
  const [user] = await db.insert(users).values({ openid: 'fk-user' }).returning();
  const [home, other] = await db.insert(households).values([{ name: '本家' }, { name: '别家' }]).returning();
  const [meal] = await db.insert(meals).values({
    householdId: home!.id, date: '2026-03-01', slot: 'dinner', expectedAt: new Date('2026-03-01T10:30:00Z'), initiatorId: user!.id,
  }).returning();
  const [foreignDish] = await db.insert(dishes).values({ householdId: other!.id, authorId: user!.id }).returning();

  await expect(db.insert(orderItems).values({
    householdId: home!.id, mealId: meal!.id, dishId: foreignDish!.id, ordererId: user!.id,
  })).rejects.toMatchObject({ cause: { code: '23503', constraint: 'order_items_dish_fk' } });
});
