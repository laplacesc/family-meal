import { describe, expect, it } from 'vitest';
import type { HouseholdSummary } from '@family-meal/shared';
import type { ApiClient, ApiRequest } from '../src/services/api';
import { HOUSEHOLD_CACHE_TTL_MS, HouseholdCache } from '../src/services/households';
import { SessionStore } from '../src/services/session';
import { MemoryStorage } from './helpers/fake-wx';

const home: HouseholdSummary = { id: 'h1', name: '周家', timezone: 'Asia/Shanghai', isCook: false, isOwner: true, createdAt: '2026-03-01T00:00:00.000Z' };

function setup(answers: Array<() => Promise<unknown>>, now: () => number = () => 0) {
  const calls: ApiRequest[] = [];
  const api: ApiClient = {
    request: <T>(req: ApiRequest) => {
      calls.push(req);
      const next = answers.shift();
      if (!next) throw new Error('unexpected request');
      return next() as Promise<T>;
    },
    login: () => Promise.resolve(),
  };
  const session = new SessionStore(new MemoryStorage());
  session.setHouseholdId('h1');
  return { calls, session, cache: new HouseholdCache(api, session, now) };
}

describe('HouseholdCache', () => {
  it('shares one request between pages until invalidated', async () => {
    const { calls, cache } = setup([
      () => Promise.resolve({ households: [home] }),
      () => Promise.resolve({ households: [{ ...home, isCook: true }] }),
    ]);
    const [a, b] = await Promise.all([cache.current(), cache.current()]);
    expect(a).toEqual(home);
    expect(b).toBe(a);
    cache.invalidate();
    expect((await cache.current())?.isCook).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('refetches once the cached list is older than the TTL, so other members\' changes show up', async () => {
    let clock = 0;
    const { calls, cache } = setup([
      () => Promise.resolve({ households: [home] }),
      () => Promise.resolve({ households: [{ ...home, isCook: true }] }),
    ], () => clock);
    expect((await cache.current())?.isCook).toBe(false);
    clock = HOUSEHOLD_CACHE_TTL_MS - 1;
    expect((await cache.current())?.isCook).toBe(false);
    clock = HOUSEHOLD_CACHE_TTL_MS;
    expect((await cache.current())?.isCook).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('retries after a failed request instead of caching the failure', async () => {
    const { cache } = setup([
      () => Promise.reject(new Error('网络不可用')),
      () => Promise.resolve({ households: [home] }),
    ]);
    await expect(cache.list()).rejects.toThrow('网络不可用');
    expect(await cache.list()).toEqual([home]);
  });

  it('follows the session when the user switches household', async () => {
    const { session, cache } = setup([() => Promise.resolve({ households: [home] })]);
    expect(await cache.current()).toEqual(home);
    session.setHouseholdId('gone');
    expect(await cache.current()).toBeNull();
  });
});
