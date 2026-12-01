import type { MealListResponse } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import type { ListSnapshot } from '../../services/changes';
import { errorMessage } from '../../services/format';
import { presentMeal } from './shared';
import type { MealCard as Card } from './shared';

const isUpcoming = (status: Card['status']) => status === 'pending_claim' || status === 'open' || status === 'locked';

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    householdName: '',
    householdId: '',
    timezone: '',
    isCook: false,
    active: [] as Card[],
    history: [] as Card[],
    nextCursor: null as string | null,
    loadingMore: false,
    moreError: '',
  },

  /** In-flight first-page request; returning to the page or pulling down while it runs reuses it. */
  inflight: null as Promise<void> | null,
  /** What the shown list was loaded from; null until the first page loads. */
  loaded: null as ListSnapshot | null,

  /** Keeps the history pages already scrolled through unless something changed since they loaded. */
  onShow() { if (getApp<AppGlobal>().changes.isStale('meals', this.loaded)) void this.load(); },
  onPullDownRefresh() { void this.load().finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { void this.loadMore(); },

  load(): Promise<void> {
    this.inflight ??= this.fetchFirstPage().finally(() => { this.inflight = null; });
    return this.inflight;
  },

  async fetchFirstPage() {
    const { api, changes, households, session } = getApp<AppGlobal>();
    const householdId = session.householdId;
    const snapshot = changes.snapshot('meals');
    this.setData({ loading: !this.data.ready, error: '' });
    try {
      if (!householdId) throw new Error('请先从首页选择一个家庭');
      const [household, page] = await Promise.all([
        households.current(),
        api.request<MealListResponse>({ path: '/meals' }),
      ]);
      if (!household || session.householdId !== householdId) throw new Error('请先从首页选择一个家庭');
      const active: Card[] = [];
      const history: Card[] = [];
      for (const meal of page.meals) {
        (isUpcoming(meal.status) ? active : history).push(presentMeal(meal, household.timezone));
      }
      this.loaded = snapshot;
      this.setData({
        householdId, householdName: household.name, timezone: household.timezone, isCook: household.isCook,
        active, history, nextCursor: page.nextCursor, moreError: '', ready: true,
      });
    } catch (error) {
      this.loaded = null;
      this.setData({ ready: false, error: errorMessage(error, '餐次读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  /** Later pages hold history only; a refresh in flight owns the list, so skip until it settles. */
  async loadMore() {
    const cursor = this.data.nextCursor;
    if (!cursor || this.inflight || this.data.loadingMore) return;
    this.setData({ loadingMore: true, moreError: '' });
    try {
      const page = await getApp<AppGlobal>().api.request<MealListResponse>({ path: `/meals?cursor=${encodeURIComponent(cursor)}` });
      if (this.data.nextCursor !== cursor) return;
      this.setData({
        history: [...this.data.history, ...page.meals.map(meal => presentMeal(meal, this.data.timezone))],
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      this.setData({ moreError: errorMessage(error, '读取失败，请重试') });
    } finally {
      this.setData({ loadingMore: false });
    }
  },
});
