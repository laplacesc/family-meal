import { MEAL_DEFAULT_TIMES, MEAL_SLOT_LABELS, MEAL_SLOTS } from '@family-meal/shared/constants';
import type { MealSlot, MealView } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { today } from './shared';
import { cookTemplates, loadTemplates, memberTemplates, promptSubscriptions } from './subscriptions';
import type { Templates } from './subscriptions';

Page({
  data: {
    loading: true,
    ready: false,
    busy: false,
    error: '',
    opening: false,
    householdId: '',
    householdName: '',
    date: '',
    minDate: '',
    slot: 'dinner' as MealSlot,
    slotIndex: 2,
    slots: MEAL_SLOTS.map(slot => MEAL_SLOT_LABELS[slot]),
    time: '',
    defaultTime: MEAL_DEFAULT_TIMES.dinner,
    templates: {} as Templates,
  },

  onLoad(options) {
    const opening = options.mode === 'open';
    this.setData({ opening });
    wx.setNavigationBarTitle({ title: opening ? '开放点单' : '发起餐次' });
    void this.load();
  },

  async load() {
    const { api, households, session } = getApp<AppGlobal>();
    const householdId = session.householdId;
    this.setData({ loading: true, ready: false, error: '' });
    try {
      if (!householdId) throw new Error('请先从首页选择一个家庭');
      const [household, templates] = await Promise.all([households.current(), loadTemplates(api)]);
      if (!household || session.householdId !== householdId) throw new Error('请先从首页选择一个家庭');
      if (this.data.opening && !household.isCook) throw new Error('请先在家庭设置中开启厨师身份');
      const date = today(household.timezone);
      this.setData({ ready: true, householdId, householdName: household.name, date, minDate: date, templates });
    } catch (error) {
      this.setData({ error: errorMessage(error, '家庭读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  setDate(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ date: event.detail.value }); },
  pickSlot(event: WechatMiniprogram.BaseEvent<Record<string, never>, { index: number }>) {
    if (this.data.busy) return;
    const slotIndex = Number(event.currentTarget.dataset.index);
    const slot = MEAL_SLOTS[slotIndex];
    if (slot) this.setData({ slotIndex, slot, time: '', defaultTime: MEAL_DEFAULT_TIMES[slot] });
  },
  setTime(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ time: event.detail.value }); },
  useDefaultTime() { this.setData({ time: '' }); },

  async submit() {
    const { ready, busy, opening, householdId, date, slot, time, templates } = this.data;
    if (!ready || busy) return;
    const { api, session } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      if (session.householdId !== householdId) throw new Error('当前家庭已切换，请返回后重试');
      await promptSubscriptions(api, templates, opening ? cookTemplates : memberTemplates);
      if (session.householdId !== householdId) throw new Error('当前家庭已切换，请返回后重试');
      const meal = await api.request<MealView>({ path: opening ? '/meals/open' : '/meals', method: 'POST', data: { date, slot, ...(time ? { time } : {}) } });
      getApp<AppGlobal>().changes.touch('meals');
      wx.redirectTo({ url: `/pages/meal/detail?id=${encodeURIComponent(meal.id)}&householdId=${encodeURIComponent(householdId)}` });
    } catch (error) {
      this.setData({ error: errorMessage(error, '餐次保存失败，请重试') });
    } finally {
      this.setData({ busy: false });
    }
  },
});
