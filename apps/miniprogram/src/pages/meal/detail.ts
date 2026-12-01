import type { MealDetail, OrderItemView, PrepList, UserProfile } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { itemStatusLabels, presentMeal } from './shared';
import type { MealCard } from './shared';
import { cookTemplates, loadTemplates, promptSubscriptions } from './subscriptions';
import type { Templates } from './subscriptions';

type TimePickerAction = 'claim' | 'change';
type PrepLineView = Omit<PrepList['lines'][number], 'orders'> & { orderSummary: string };

interface ModalResult {
  confirmed: boolean;
  value: string;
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
    prep: null as null | { lines: PrepLineView[] },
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

  onLoad(options) {
    this.setData({ mealId: options.id ?? '', householdId: options.householdId ?? '' });
  },

  // Actions refresh through load() while still busy; only skip the re-entry triggered by returning to the page.
  onShow() { if (!this.data.busy) void this.load(); },

  async load() {
    const { api, households: householdCache, session } = getApp<AppGlobal>();
    this.setData({ loading: true, ready: false, error: '', timePickerAction: null });
    try {
      const targetId = this.data.householdId;
      const [households, me] = await Promise.all([householdCache.list(), api.request<UserProfile>({ path: '/me' })]);
      if (targetId && session.householdId !== targetId) {
        if (!households.some(household => household.id === targetId)) throw new Error('你不是该家庭的成员');
        session.setHouseholdId(targetId);
      }
      const householdId = session.householdId;
      if (!householdId) throw new Error('请先从首页选择一个家庭');
      const household = households.find(member => member.id === householdId);
      if (!household) throw new Error('请先从首页选择一个家庭');
      const mealResponse = await api.request<MealDetail>({ path: `/meals/${this.data.mealId}` });
      const presented = presentMeal(mealResponse, household.timezone);
      // Spec: members may add items while the meal waits for a cook or is open.
      const canOrder = mealResponse.status === 'pending_claim' || mealResponse.status === 'open';
      const canClaim = household.isCook && mealResponse.status === 'pending_claim';
      const isCook = mealResponse.cookId === me.id;
      const isInitiator = mealResponse.initiatorId === me.id;
      const canManage = isInitiator && mealResponse.status === 'pending_claim';
      const canServe = isCook && mealResponse.status === 'locked';
      const canCancel = isCook && (mealResponse.status === 'open' || mealResponse.status === 'locked');
      const items = mealResponse.items.map(item => ({
        ...item,
        statusLabel: itemStatusLabels[item.status],
      }));
      const requests: Promise<unknown>[] = [loadTemplates(api)];
      let prep: { lines: PrepLineView[] } | null = null;
      if (isCook) {
        requests.push(
          api.request<PrepList>({ path: `/meals/${this.data.mealId}/prep` })
            .then(result => {
              prep = {
                lines: result.lines.map(({ orders, ...line }) => ({
                  ...line,
                  orderSummary: orders.map(({ ordererNickname, note }) =>
                    `${ordererNickname ?? '家庭成员'}${note ? `（${note}）` : ''}`).join('、'),
                })),
              };
            }),
        );
      }
      const results = await Promise.all(requests);
      const templates = results[0] as Templates;
      this.setData({
        meal: presented, items, prep,
        householdId, userId: me.id,
        canOrder, canClaim, isCook, isInitiator, canManage, canServe, canCancel, templates,
        ready: true,
      });
    } catch (error) {
      this.setData({ error: errorMessage(error, '餐次读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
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
      await this.load();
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
      await this.load();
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
      await this.load();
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
