import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MealDetail } from '@family-meal/shared';
import { createApiClient } from '../src/services/api';
import { ChangeTracker } from '../src/services/changes';
import { HouseholdCache } from '../src/services/households';
import { SessionStore } from '../src/services/session';
import { BASE, FakeWx, MemoryStorage, json } from './helpers/fake-wx';

interface DetailPage {
  data: { pickedTime: string; timePickerAction: string | null };
  setData: (patch: Record<string, unknown>) => void;
  onLoad: (options: { id: string }) => void;
  load: () => Promise<void>;
  openTimePicker: (event: { currentTarget: { dataset: { action: 'claim' } } }) => void;
  onTimePick: (event: { detail: { value: string } }) => void;
  confirmTimePicker: () => Promise<void>;
  cancelTimePicker: () => void;
}

const mealPath = '/meals/meal-1';
const household = { id: 'home-1', name: '家庭', timezone: 'Asia/Shanghai', isCook: true, isOwner: false };

async function setup(acceptSubscription = true) {
  const meal: MealDetail = {
    id: 'meal-1', date: '2026-12-01', slot: 'dinner', expectedAt: '2026-12-01T10:30:00Z', status: 'pending_claim',
    initiatorId: 'member-1', cookId: null, cookNickname: null, cancelReason: null, items: [],
  };
  const network = new FakeWx((req) => {
    switch (req.url.slice(BASE.length)) {
      case '/households': return json(200, { households: [household] });
      case '/me': return json(200, { id: 'cook-1' });
      case '/dishes?limit=50': return json(200, { dishes: [], nextCursor: null });
      case '/subscriptions/templates': return json(200, { templates: { meal_served: 'template-1' } });
      case '/subscriptions': return json(200, {});
      case mealPath: return json(200, meal);
      case `${mealPath}/prep`: return json(200, { meal, lines: [] });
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
  const api = createApiClient({ wx: network, session, baseUrl: () => BASE });
  const requestSubscribeMessage = vi.fn((options: WechatMiniprogram.RequestSubscribeMessageOption) => {
    options.success?.({ errMsg: 'requestSubscribeMessage:ok', 'template-1': acceptSubscription ? 'accept' : 'reject' });
  });
  const register = vi.fn<(definition: DetailPage) => void>();
  vi.resetModules();
  vi.stubGlobal('Page', register);
  vi.stubGlobal('wx', { requestSubscribeMessage });
  vi.stubGlobal('getApp', () => ({ api, session, households: new HouseholdCache(api, session), changes: new ChangeTracker(session) }));
  // The page registers itself through the global Page() while its module loads, so each test loads it after stubbing globals.
  await import('../src/pages/meal/detail');
  const page = register.mock.calls[0]?.[0];
  if (!page) throw new Error('meal detail page did not register');
  page.setData = patch => Object.assign(page.data, patch);
  page.onLoad({ id: meal.id });
  await page.load();
  page.openTimePicker({ currentTarget: { dataset: { action: 'claim' } } });
  return { page, network, requestSubscribeMessage };
}

const claimPath = `${mealPath}/claim`;

afterEach(() => vi.unstubAllGlobals());

describe('meal detail claim picker', () => {
  it('prefills the expected time and only posts the changed time on confirmation', async () => {
    const { page, network, requestSubscribeMessage } = await setup();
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
    const { page, network } = await setup(false);

    await page.confirmTimePicker();

    expect(network.to(claimPath)[0]?.data).toEqual({ time: '18:30' });
    expect(network.to('/subscriptions')).toEqual([]);
  });

  it('cancels and discards the edit without claiming or prompting', async () => {
    const { page, network, requestSubscribeMessage } = await setup();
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