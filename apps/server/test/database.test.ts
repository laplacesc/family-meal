import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DISH_CATEGORIES } from '@family-meal/shared';
import { asc, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { expect, it } from 'vitest';
import { connectDb } from '../src/db/client';
import { dishCategories, dishes, households, meals, orderItems, users } from '../src/db/schema';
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

it('seeds the default categories once for households that existed before categories', async () => {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/family_meal';
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const before = await mkdtemp(join(tmpdir(), 'migrations-'));
  const { db: old, pool } = connectDb(url, schema);
  try {
    // The migrations as they stood before dish categories.
    const journal = JSON.parse(await readFile('drizzle/meta/_journal.json', 'utf8')) as { entries: { tag: string }[] };
    const cut = journal.entries.findIndex(entry => entry.tag === '0005_dish_categories');
    await cp('drizzle', before, { recursive: true });
    await writeFile(join(before, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, cut) }));
    await pool.query('CREATE SCHEMA ' + schema);
    await migrate(old, { migrationsFolder: before, migrationsSchema: schema });
    // The ORM schema already has dishes.category_id, so legacy rows go in as plain SQL.
    const { rows: [user] } = await pool.query<{ id: string }>("INSERT INTO users (openid) VALUES ('legacy-cook') RETURNING id");
    const { rows: [home] } = await pool.query<{ id: string }>("INSERT INTO households (name) VALUES ('老家') RETURNING id");
    await pool.query('INSERT INTO dishes (household_id, author_id) VALUES ($1, $2)', [home!.id, user!.id]);

    await migrate(old, { migrationsFolder: 'drizzle', migrationsSchema: schema });

    const seeded = await old.select().from(dishCategories).where(eq(dishCategories.householdId, home!.id))
      .orderBy(asc(dishCategories.sortOrder));
    expect(seeded.map(category => category.name)).toEqual([...DEFAULT_DISH_CATEGORIES]);
    expect((await old.select().from(dishes).where(eq(dishes.householdId, home!.id)))[0]!.categoryId).toBeNull();
  } finally {
    await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await pool.end();
    await rm(before, { recursive: true });
  }
});
