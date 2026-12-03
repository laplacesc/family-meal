import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from '../db/client';
import { households } from '../db/schema';

export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Takes the per-household row lock (FOR UPDATE) inside `tx` and returns the household,
 * or `undefined` when it does not exist or is closed. Every mutation of membership, cook duty,
 * invites and (for the meals module) cook-owned meal state MUST call this first and re-read what
 * it validates afterwards, so concurrent join/leave/cook-toggle/meal-lock requests serialize.
 * MySQL has no FOR NO KEY UPDATE, so this is the stronger lock: foreign-key checks of rows that merely reference
 * the household take a shared lock on it and wait for the holder, which this data size can afford.
 */
export async function lockOpenHousehold(tx: Tx, householdId: string) {
  const [household] = await tx
    .select()
    .from(households)
    .where(and(eq(households.id, householdId), isNull(households.closedAt)))
    .for('update');
  return household;
}
