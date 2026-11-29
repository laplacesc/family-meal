import type { HouseholdSummary, MealListResponse } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage, presentMeal } from './shared';

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    householdName: '',
    householdId: '',
    isCook: false,
    active: [] as ReturnType<typeof presentMeal>[],
    history: [] as ReturnType<typeof presentMeal>[],
  },

  onShow() { void this.load(); },
  onPullDownRefresh() { void this.load().finally(() => wx.stopPullDownRefresh()); },

  async load() {
    if (!this.data.ready && this.data.error === '正在读取') return;
    const { api, session } = getApp<AppGlobal>();
    const householdId = session.householdId;
    this.setData({ loading: true, ready: false, error: '正在读取' });
    try {
      if (!householdId) throw new Error('请先从首页选择一个家庭');
      const [{ households }, { meals }] = await Promise.all([
        api.request<{ households: HouseholdSummary[] }>({ path: '/households' }),
        api.request<MealListResponse>({ path: '/meals' }),
      ]);
      const household = households.find(member => member.id === householdId);
      if (!household || session.householdId !== householdId) throw new Error('请先从首页选择一个家庭');
      const active: ReturnType<typeof presentMeal>[] = [];
      const history: ReturnType<typeof presentMeal>[] = [];
      for (const meal of meals) {
        const upcoming = meal.status === 'pending_claim' || meal.status === 'open' || meal.status === 'locked';
        (upcoming ? active : history).push(presentMeal(meal, household.timezone));
      }
      this.setData({ householdId, householdName: household.name, isCook: household.isCook, active, history, ready: true, error: '' });
    } catch (error) {
      this.setData({ error: errorMessage(error, '餐次读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },
});
