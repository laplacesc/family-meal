import type { HouseholdSummary, MealDetail, OrderItemView, PrepList, UserProfile } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import type { ApiClient } from '../../services/api';
import { errorMessage } from '../../services/format';
import { itemStatusLabels, presentMeal } from './shared';
import type { MealCard } from './shared';
import { cookTemplates, loadTemplates, promptSubscriptions } from './subscriptions';
import type { Templates } from './subscriptions';

type TimePickerAction = 'claim' | 'change';
type PrepLineView = Omit<PrepList['lines'][number], 'orders'> & { orderSummary: string };
type PrepView = { lines: PrepLineView[] };

interface ModalResult {
  confirmed: boolean;
  value: string;
}

/** What the first load resolves once; later refreshes reuse it for the page's lifetime. */
interface PageContext {
  household: HouseholdSummary;
  userId: string;
  templates: Templates;
}

/** Only pass the fields that are set: wx.showModal fails on an `undefined` field instead of ignoring it. */
function showModal(title: string, options: { placeholder?: string; editable?: boolean; content?: string } = {}): Promise<ModalResult> {
  return new Promise((resolve, reject) => {
    wx.showModal({
      title,
      ...(options.editable ? { editable: true } : {}),
      ...(options.placeholder ? { placeholderText: options.placeholder } : {}),
      ...(options.content ? { content: options.content } : {}),
      confirmText: '确定',
      cancelText: '取消',
      success(result) {
        resolve({ confirmed: result.confirm, value: result.content ?? '' });
      },
      fail(error) { reject(new Error(error.errMsg)); },
    });
  });
}

function presentPrep(result: PrepList): PrepView {
  return {
    lines: result.lines.map(({ orders, ...line }) => ({
      ...line,
      orderSummary: orders.map(({ ordererNickname, note }) =>
        `${ordererNickname ?? '家庭成员'}${note ? `（${note}）` : ''}`).join('、'),
    })),
  };
}

/** The meal, plus its prep list when the caller is the cook, as page data. Throws before anything is committed. */
async function fetchMeal(api: ApiClient, mealId: string, { household, userId }: PageContext) {
  const { items, ...meal } = await api.request<MealDetail>({ path: `/meals/${mealId}` });
  const isCook = meal.cookId === userId;
  const prep = isCook ? presentPrep(await api.request<PrepList>({ path: `/meals/${mealId}/prep` })) : null;
  const { status } = meal;
  const isInitiator = meal.initiatorId === userId;
  return {
    meal: presentMeal(meal, household.timezone),
    items: items.map(item => ({ ...item, statusLabel: itemStatusLabels[item.status] })),
    prep,
    // Spec: members may add items while the meal waits for a cook or is open.
    canOrder: status === 'pending_claim' || status === 'open',
    canClaim: household.isCook && status === 'pending_claim',
    isCook,
    isInitiator,
    canManage: isInitiator && status === 'pending_claim',
    canServe: isCook && status === 'locked',
    canCancel: isCook && (status === 'open' || status === 'locked'),
  };
}

Page({
  data: {
    loading: true,
    ready: false,
    busy: false,
    error: '',
    mealId: '',
    householdId: '',
    userId: '',
    meal: null as null | MealCard,
    items: [] as (OrderItemView & { statusLabel: string | null })[],
    prep: null as null | PrepView,
    canOrder: false,
    canClaim: false,
    isInitiator: false,
    isCook: false,
    canManage: false,
    canServe: false,
    canCancel: false,
    timePickerAction: null as TimePickerAction | null,
    pickedTime: '',
    templates: {} as Templates,
  },

  /** Set once the page's household and viewer are resolved. */
  pageContext: null as PageContext | null,
  /** Each load or refresh takes a fresh id; only the latest one may commit its answer or error. */
  requestId: 0,

  onLoad(options) {
    this.setData({ mealId: options.id ?? '', householdId: options.householdId ?? '' });
    return this.load();
  },

  // Returning to the page refreshes silently; actions refresh themselves while busy, and the first load is already running.
  onShow() {
    if (this.data.busy || this.data.loading) return;
    return this.data.ready ? this.refresh() : this.load();
  },

  /** First load only (and its retry button): shows the full-page loading state. */
  async load() {
    const { api, households: householdCache, session } = getApp<AppGlobal>();
    const request = ++this.requestId;
    this.setData({ loading: true, error: '' });
    try {
      let context = this.pageContext;
      if (!context) {
        const targetId = this.data.householdId || session.householdId;
        const [households, me, templates] = await Promise.all([
          householdCache.list(),
          api.request<UserProfile>({ path: '/me' }),
          loadTemplates(api),
        ]);
        const household = households.find(member => member.id === targetId);
        if (!household) {
          throw new Error(this.data.householdId && this.data.householdId !== session.householdId
            ? '你不是该家庭的成员' : '请先从首页选择一个家庭');
        }
        context = { household, userId: me.id, templates };
        this.pageContext = context;
      }
      const householdId = context.household.id;
      if (session.householdId !== householdId) session.setHouseholdId(householdId);
      const fetched = await fetchMeal(api, this.data.mealId, context);
      if (request !== this.requestId) return;
      this.setData({ ...fetched, householdId, userId: context.userId, templates: context.templates, ready: true });
    } catch (error) {
      if (request === this.requestId) this.setData({ error: errorMessage(error, '餐次读取失败，请重试') });
    } finally {
      if (request === this.requestId) this.setData({ loading: false });
    }
  },

  /**
   * Re-reads only the meal (and the cook's prep list); the households, `/me` and templates from the first load are reused
   * and `loading`/`ready` never change. A failure keeps what is on screen and shows the error.
   */
  async refresh() {
    const context = this.pageContext;
    if (!context) return;
    const { api, session } = getApp<AppGlobal>();
    const request = ++this.requestId;
    try {
      if (session.householdId !== context.household.id) session.setHouseholdId(context.household.id);
      const fetched = await fetchMeal(api, this.data.mealId, context);
      if (request !== this.requestId) return;
      const { timePickerAction } = this.data;
      // An open time picker survives the refresh unless the meal changed under it and its button is gone.
      const pickerGone = timePickerAction === 'claim' ? !fetched.canClaim : timePickerAction === 'change' ? !fetched.canCancel : false;
      this.setData({ ...fetched, error: '', ...(pickerGone ? { timePickerAction: null } : {}) });
    } catch (error) {
      if (request === this.requestId) this.setData({ error: errorMessage(error, '餐次刷新失败，请重试') });
    }
  },

  addItem() {
    const { mealId, householdId } = this.data;
    wx.navigateTo({ url: `/pages/meal/order?id=${mealId}&householdId=${householdId}` });
  },

  async itemAction(event: WechatMiniprogram.CustomEvent<{ action: string; id: string }>) {
    const { action, id } = event.currentTarget.dataset as { action: string; id: string };
    const { mealId, busy } = this.data;
    if (busy) return;
    const { api } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      if (action === 'reject') {
        const reason = await showModal('拒绝这道菜', { editable: true, placeholder: '说明原因（必填）' });
        if (!reason.confirmed) throw new Error('已取消');
        const value = reason.value.trim();
        if (!value) throw new Error('请填写拒绝原因');
        await api.request<OrderItemView>({ path: `/meals/${mealId}/items/${id}/reject`, method: 'POST', data: { reason: value } });
      } else if (action === 'accept') {
        await api.request<OrderItemView>({ path: `/meals/${mealId}/items/${id}/accept`, method: 'POST' });
      } else {
        await api.request<OrderItemView>({ path: `/meals/${mealId}/items/${id}/withdraw`, method: 'POST' });
      }
      getApp<AppGlobal>().changes.touch('meals');
      await this.refresh();
    } catch (error) {
      const message = errorMessage(error, '操作失败，请重试');
      if (message !== '已取消') this.setData({ error: message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async mealAction(event: WechatMiniprogram.CustomEvent<{ action: string }>) {
    const { action } = event.currentTarget.dataset as { action: string };
    const { mealId, busy } = this.data;
    if (busy) return;
    const { api } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      if (action === 'cancel') {
        const reason = await showModal('取消这顿饭', { editable: true, placeholder: '说明取消原因（必填）' });
        if (!reason.confirmed) throw new Error('已取消');
        const value = reason.value.trim();
        if (!value) throw new Error('请填写取消原因');
        await api.request({ path: `/meals/${mealId}/cancel`, method: 'POST', data: { reason: value } });
      } else {
        await api.request({ path: `/meals/${mealId}/${action}`, method: 'POST' });
      }
      getApp<AppGlobal>().changes.touch('meals');
      await this.refresh();
    } catch (error) {
      const message = errorMessage(error, '操作失败，请重试');
      if (message !== '已取消') this.setData({ error: message });
    } finally {
      this.setData({ busy: false });
    }
  },

  async confirmTimePicker() {
    const { timePickerAction, mealId, pickedTime, busy, templates } = this.data;
    if (busy || !timePickerAction || !pickedTime) return;
    const { api } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      const data = { time: pickedTime };
      if (timePickerAction === 'claim') {
        await promptSubscriptions(api, templates, cookTemplates);
        await api.request({ path: `/meals/${mealId}/claim`, method: 'POST', data });
      } else {
        await api.request({ path: `/meals/${mealId}/time`, method: 'PUT', data });
      }
      getApp<AppGlobal>().changes.touch('meals');
      this.setData({ timePickerAction: null });
      await this.refresh();
    } catch (error) {
      this.setData({ error: errorMessage(error, timePickerAction === 'claim' ? '认领失败，请重试' : '修改失败，请重试') });
    } finally {
      this.setData({ busy: false });
    }
  },

  openTimePicker(event: WechatMiniprogram.BaseEvent<Record<string, never>, { action: TimePickerAction }>) {
    if (this.data.busy || !this.data.meal) return;
    this.setData({ timePickerAction: event.currentTarget.dataset.action, pickedTime: this.data.meal.timeLabel });
  },
  cancelTimePicker() { this.setData({ timePickerAction: null }); },
  onTimePick(event: WechatMiniprogram.CustomEvent<{ value: string }>) { this.setData({ pickedTime: event.detail.value }); },
});
