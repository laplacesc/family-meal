import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { connectDb } from '../src/db/client';
import { requireUtf8mb4Bin } from '../src/db/charset';
import { dishes, households, meals, memberships, orderItems, users } from '../src/db/schema';
import { TEST_DATABASE_URL, testDb, urlFor } from './fixtures/database';

const { db, pool } = testDb();

const newUser = async (openid = `openid-${randomUUID()}`) => {
  const id = randomUUID();
  await db.insert(users).values({ id, openid });
  return id;
};
const newHousehold = async (name = '本家') => {
  const id = randomUUID();
  await db.insert(households).values({ id, name });
  return id;
};

it('migrates a clean database with the family time zone default', async () => {
  const id = await newHousehold('周家饭桌');
  const [family] = await db.select().from(households).where(eq(households.id, id));
  expect(family).toMatchObject({ name: '周家饭桌', timezone: 'Asia/Shanghai' });
});

it('stores emoji and compares text case-sensitively', async () => {
  await newUser('OpenID-Case');
  await newUser('openid-case');
  const [row] = await db.select({ nickname: users.nickname }).from(users).where(eq(users.openid, 'OpenID-Case'));
  expect(row).toBeDefined();
  const emojiUser = await newUser();
  await db.update(users).set({ nickname: '小明🍜' }).where(eq(users.id, emojiUser));
  expect((await db.select().from(users).where(eq(users.id, emojiUser)))[0]!.nickname).toBe('小明🍜');
});

it('rejects an order item that references another household dish', async () => {
  const user = await newUser();
  const home = await newHousehold('本家');
  const other = await newHousehold('别家');
  const mealId = randomUUID();
  await db.insert(meals).values({
    id: mealId, householdId: home, date: '2026-03-01', slot: 'dinner', expectedAt: new Date('2026-03-01T10:30:00Z'), initiatorId: user,
  });
  const foreignDish = randomUUID();
  await db.insert(dishes).values({ id: foreignDish, householdId: other, authorId: user });

  await expect(db.insert(orderItems).values({ householdId: home, mealId, dishId: foreignDish, ordererId: user }))
    .rejects.toMatchObject({ cause: { code: 'ER_NO_REFERENCED_ROW_2', message: expect.stringContaining('order_items_dish_fk') } });
});

it('allows only one live meal per household, date and slot', async () => {
  const user = await newUser();
  const home = await newHousehold();
  const meal = { householdId: home, date: '2026-03-02', slot: 'dinner' as const, expectedAt: new Date('2026-03-02T10:30:00Z'), initiatorId: user };
  const firstId = randomUUID();
  await db.insert(meals).values({ ...meal, id: firstId });
  await expect(db.insert(meals).values(meal))
    .rejects.toMatchObject({ cause: { code: 'ER_DUP_ENTRY', message: expect.stringContaining('meals_active_per_slot') } });
  // Cancelled and expired meals no longer hold the slot, and any number of them may coexist.
  await db.update(meals).set({ status: 'cancelled' }).where(eq(meals.id, firstId));
  await db.insert(meals).values({ ...meal, status: 'expired' });
  await db.insert(meals).values(meal);
});

it('allows only one current owner per household', async () => {
  const home = await newHousehold();
  const [a, b, c] = [await newUser(), await newUser(), await newUser()];
  await db.insert(memberships).values({ householdId: home, userId: a, isOwner: true });
  await expect(db.insert(memberships).values({ householdId: home, userId: b, isOwner: true }))
    .rejects.toMatchObject({ cause: { code: 'ER_DUP_ENTRY', message: expect.stringContaining('memberships_one_owner') } });
  // A former owner who left does not count.
  await db.update(memberships).set({ leftAt: new Date() }).where(eq(memberships.userId, a));
  await db.insert(memberships).values({ householdId: home, userId: b, isOwner: true });
  await db.insert(memberships).values({ householdId: home, userId: c, isOwner: false });
});

it('enforces CHECK constraints', async () => {
  const home = await newHousehold();
  const user = await newUser();
  await expect(pool.query(
    "INSERT INTO images (id, household_id, owner_id, purpose, object_key) VALUES (?, ?, ?, 'avatar', ?)",
    [randomUUID(), home, user, `k-${randomUUID()}`],
  )).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
});

it('refuses to migrate a database without utf8mb4 and binary collation', async () => {
  const name = 'test_' + randomUUID().replaceAll('-', '');
  const admin = connectDb(TEST_DATABASE_URL);
  await admin.pool.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const wrong = connectDb(urlFor(name));
  try {
    await expect(requireUtf8mb4Bin(wrong.pool)).rejects.toThrow(/utf8mb4_bin.*utf8mb4_0900_ai_ci/);
    await expect(requireUtf8mb4Bin(pool)).resolves.toBeUndefined();
  } finally {
    await wrong.pool.end();
    await admin.pool.query(`DROP DATABASE \`${name}\``);
    await admin.pool.end();
  }
});
