import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MealDetail, OrderItemView } from '@family-meal/shared';
import { createApiClient } from '../src/services/api';
import { ChangeTracker } from '../src/services/changes';
import { HouseholdCache } from '../src/services/households';
import { SessionStore } from '../src/services/session';
import { BASE, FakeWx, MemoryStorage, deferred, flush, json, nth } from './helpers/fake-wx';
import type { Reply } from './helpers/fake-wx';

interface DetailPage {
  data: {
    pickedTime: string;
    timePickerAction: string | null;
    loading: boolean;
    ready: boolean;
    error: string;
    meal: { timeLabel: string } | null;
    items: (OrderItemView & { statusLabel: string | null })[];
    prep: { lines: { portions: number; orderSummary: string }[] } | null;
  };
  setData: (patch: Record<string, unknown>) => void;
  onLoad: (options: { id: string }) => Promise<void>;
  onShow: () => Promise<void> | undefined;
  itemAction: (event: { currentTarget: { dataset: { action: 'accept'; id: string } } }) => Promise<void>;
  openTimePicker: (event: { currentTarget: { dataset: { action: 'claim' } } }) => void;
  onTimePick: (event: { detail: { value: string } }) => void;
  confirmTimePicker: () => Promise<void>;
  cancelTimePicker: () => void;
}

const mealPath = '/meals/meal-1';
const prepPath = `${mealPath}/prep`;
const acceptPath = `${mealPath}/items/item-1/accept`;
const household = { id: 'home-1', name: '家庭', timezone: 'Asia/Shanghai', isCook: true, isOwner: false };

async function setup({ acceptSubscription = true, assignedCook = false } = {}) {
  const meal: MealDetail = {
    id: 'meal-1', date: '2026-12-01', slot: 'dinner', expectedAt: '2026-12-01T10:30:00Z',
    status: assignedCook ? 'open' : 'pending_claim',
    initiatorId: 'member-1', cookId: assignedCook ? 'cook-1' : null, cookNickname: null, cancelReason: null,
    items: [{
      id: 'item-1', dishId: 'dish-1', dishName: '炒饭', coverUrl: null,
      ordererId: 'member-1', ordererNickname: '小明', note: '少盐', status: 'submitted', rejectReason: null,
    }],
  };
  const mealReply = vi.fn((): Reply | Promise<Reply> => json(200, meal));
  const prepReply = vi.fn(() => json(200, {
    meal,
    lines: meal.items.filter(item => item.status === 'accepted').map(item => ({
      dishId: item.dishId, dishName: item.dishName, portions: 1, orders: [item],
    })),
  }));
  const network = new FakeWx((req) => {
    switch (req.url.slice(BASE.length)) {
      case '/households': return json(200, { households: [household] });
      case '/me': return json(200, { id: 'cook-1' });
      case '/subscriptions/templates': return json(200, { templates: { meal_served: 'template-1' } });
      case '/subscriptions': return json(200, {});
      case mealPath: return mealReply();
      case prepPath: return prepReply();
      case acceptPath: {
        const item: OrderItemView = { ...nth(meal.items, 0), status: 'accepted' };
        meal.items = [item];
        return json(200, item);
      }
      case `${mealPath}/claim`:
        meal.status = 'open';
        meal.cookId = 'cook-1';
        return json(200, meal);
      default: return json(404, {});
    }
  });
  const session = new SessionStore(new MemoryStorage());
  session.setToken('token-1');
  session.setHouseholdId(household.id);
  const api = createApiClient({ wx: network, session, target: () => ({ kind: 'url', baseUrl: BASE }) });
  const requestSubscribeMessage = vi.fn((options: WechatMiniprogram.RequestSubscribeMessageOption) => {
    options.success?.({ errMsg: 'requestSubscribeMessage:ok', 'template-1': acceptSubscription ? 'accept' : 'reject' });
  });
  const register = vi.fn<(definition: DetailPage) => void>();
  vi.resetModules();
  vi.stubGlobal('Page', register);
  vi.stubGlobal('wx', { requestSubscribeMessage });
  let now = 0;
  const households = new HouseholdCache(api, session, () => now);
  const changes = new ChangeTracker(session);
  vi.stubGlobal('getApp', () => ({ api, session, households, changes }));
  // The page registers itself through the global Page() while its module loads, so each test loads it after stubbing globals.
  await import('../src/pages/meal/detail');
  const page = register.mock.calls[0]?.[0];
  if (!page) throw new Error('meal detail page did not register');
  const setData = vi.fn((patch: Record<string, unknown>) => { Object.assign(page.data, patch); });
  page.setData = setData;
  const initialLoad = page.onLoad({ id: meal.id });
  page.onShow(); // WeChat also fires onShow immediately on entry.
  await initialLoad;
  const initialRequests = network.requests.length;
  setData.mockClear();
  return {
    page, network, requestSubscribeMessage, setData, meal, mealReply, prepReply,
    expireHouseholdCache: () => { now += 60_001; },
    refreshPaths: () => network.requests.slice(initialRequests).map(req => req.url.slice(BASE.length)),
  };
}

const claimPath = `${mealPath}/claim`;

async function setupClaim(acceptSubscription = true) {
  const result = await setup({ acceptSubscription });
  result.page.openTimePicker({ currentTarget: { dataset: { action: 'claim' } } });
  return result;
}

afterEach(() => vi.unstubAllGlobals());

describe('meal detail claim picker', () => {
  it('prefills the expected time and only posts the changed time on confirmation', async () => {
    const { page, network, requestSubscribeMessage } = await setupClaim();
    expect(page.data.pickedTime).toBe('18:30');
    page.onTimePick({ detail: { value: '19:00' } });
    expect(network.to(claimPath)).toEqual([]);
    expect(requestSubscribeMessage).not.toHaveBeenCalled();

    await page.confirmTimePicker();

    expect(network.to(claimPath)).toMatchObject([{ method: 'POST', data: { time: '19:00' } }]);
    expect(requestSubscribeMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tmplIds: ['template-1'] }));
    expect(network.to('/subscriptions')[0]?.data).toEqual({ accepted: ['meal_served'] });
    expect(page.data.timePickerAction).toBeNull();
  });

  it('can confirm without changing the time or granting permission', async () => {
    const { page, network } = await setupClaim(false);

    await page.confirmTimePicker();

    expect(network.to(claimPath)[0]?.data).toEqual({ time: '18:30' });
    expect(network.to('/subscriptions')).toEqual([]);
  });

  it('cancels and discards the edit without claiming or prompting', async () => {
    const { page, network, requestSubscribeMessage } = await setupClaim();
    page.onTimePick({ detail: { value: '19:00' } });

    page.cancelTimePicker();
    await page.confirmTimePicker();

    expect(page.data.timePickerAction).toBeNull();
    expect(network.to(claimPath)).toEqual([]);
    expect(requestSubscribeMessage).not.toHaveBeenCalled();
    page.openTimePicker({ currentTarget: { dataset: { action: 'claim' } } });
    expect(page.data.pickedTime).toBe('18:30');
  });
});

describe('meal detail silent refresh', () => {
  it('accepts an item and updates its status and prep list without replacing the loaded page', async () => {
    const { page, setData, meal, mealReply, refreshPaths, expireHouseholdCache } = await setup({ assignedCook: true });
    expireHouseholdCache();
    const refreshed = deferred<Reply>();
    mealReply.mockReturnValueOnce(refreshed.promise);

    const accept = page.itemAction({ currentTarget: { dataset: { action: 'accept', id: 'item-1' } } });
    await flush();

    expect(refreshPaths()).toEqual([acceptPath, mealPath]);
    expect(page.data).toMatchObject({ loading: false, ready: true, items: [{ statusLabel: '待处理' }] });

    refreshed.resolve(json(200, meal));
    await accept;

    expect(refreshPaths()).toEqual([acceptPath, mealPath, prepPath]);
    expect(page.data.items).toMatchObject([{ status: 'accepted', statusLabel: '已接受' }]);
    expect(page.data.prep?.lines).toMatchObject([{ portions: 1, orderSummary: '小明（少盐）' }]);
    for (const [patch] of setData.mock.calls) {
      expect(patch).not.toHaveProperty('loading');
      expect(patch).not.toHaveProperty('ready');
    }
  });

  it('refreshes only the meal on return when the viewer is not its assigned cook', async () => {
    const { page, meal, refreshPaths, expireHouseholdCache } = await setup();
    expireHouseholdCache();
    meal.expectedAt = '2026-12-01T11:00:00Z';

    await page.onShow();

    expect(refreshPaths()).toEqual([mealPath]);
    expect(page.data.meal?.timeLabel).toBe('19:00');
  });

  it('keeps the existing meal and prep visible when the prep refresh fails', async () => {
    const { page, meal, prepReply, refreshPaths } = await setup({ assignedCook: true });
    const before = { ...page.data };
    meal.expectedAt = '2026-12-01T11:00:00Z';
    prepReply.mockReturnValueOnce(json(500, { error: { message: '备餐清单暂不可用' } }));

    await page.onShow();

    expect(refreshPaths()).toEqual([mealPath, prepPath]);
    expect(page.data).toEqual({ ...before, error: '备餐清单暂不可用' });
  });

  it('does not overwrite a newer refresh when an older response arrives last', async () => {
    const { page, meal, mealReply } = await setup();
    const delayed = deferred<Reply>();
    const olderMeal = { ...meal, expectedAt: '2026-12-01T11:00:00Z' };
    mealReply.mockReturnValueOnce(delayed.promise);
    const olderRefresh = page.onShow();

    meal.expectedAt = '2026-12-01T11:30:00Z';
    await page.onShow();
    delayed.resolve(json(200, olderMeal));
    await olderRefresh;

    expect(page.data.meal?.timeLabel).toBe('19:30');
  });
});