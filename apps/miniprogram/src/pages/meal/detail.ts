import { PAGE_SIZE_MAX } from '@family-meal/shared/constants';
import type { DishListResponse, MealDetail, OrderItemView, PrepList, UserProfile } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import type { ApiClient } from '../../services/api';
import { errorMessage } from '../../services/format';
import { itemStatusLabels, presentMeal } from './shared';
import { cookTemplates, loadTemplates, orderTemplates, promptSubscriptions } from './subscriptions';
import type { Templates } from './subscriptions';

interface DishChoice {
  id: string;
  name: string;
}

type TimePickerAction = 'claim' | 'change';
type PrepLineView = Omit<PrepList['lines'][number], 'orders'> & { orderSummary: string };

/** Every listed dish for the picker, following the list's pages. */
async function listedDishes(api: ApiClient): Promise<DishChoice[]> {
  const choices: DishChoice[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page: DishListResponse = await api.request<DishListResponse>({ path: `/dishes?limit=${PAGE_SIZE_MAX}${query}` });
    for (const dish of page.dishes) if (dish.status === 'listed') choices.push({ id: dish.id, name: dish.name });
    cursor = page.nextCursor;
  } while (cursor);
  return choices;
}

interface ModalResult {
  confirmed: boolean;
  value: string;
}

function showModal(title: string, options: { placeholder?: string; editable?: boolean; content?: string } = {}): Promise<ModalResult> {
  return new Promise(resolve => {
    wx.showModal({
      title,
      editable: options.editable,
      placeholderText: options.placeholder,
      content: options.content,
      confirmText: '确定',
      cancelText: '取消',
      success(result) {
        resolve({ confirmed: result.confirm, value: result.content ?? '' });
      },
      fail() { resolve({ confirmed: false, value: '' }); },
    });
  });
}

const ACTION_SHEET_MAX = 6;

/** wx.showActionSheet shows at most 6 entries, so longer menus page with a trailing “更多” entry. */
async function pickDish(dishes: readonly DishChoice[]): Promise<DishChoice> {
  for (let start = 0; ; ) {
    const rest = dishes.length - start;
    const pageSize = rest > ACTION_SHEET_MAX ? ACTION_SHEET_MAX - 1 : rest;
    const page = dishes.slice(start, start + pageSize);
    const more = rest > pageSize;
    // Executor form: Promise.withResolvers (ES2024) is missing from WeChat's JS engines.
    const tapIndex = await new Promise<number>((resolve, reject) => {
      wx.showActionSheet({
        itemList: [...page.map(({ name }) => name), ...(more ? ['更多菜品…'] : [])],
        success: result => resolve(result.tapIndex),
        fail: () => reject(new Error('已取消')),
      });
    });
    const dish = page[tapIndex];
    if (dish) return dish;
    start = more ? start + pageSize : 0;
  }
}

Page({
  data: {
    loading: true,
    ready: false,
    busy: false,
    error: '',
    mealId: '',
    householdId: '',
    householdName: '',
    userId: '',
    meal: null as null | ReturnType<typeof presentMeal>,
    items: [] as (OrderItemView & { statusLabel: string | null })[],
    dishes: [] as DishChoice[],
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
      const dishRequests: Promise<unknown>[] = [loadTemplates(api)];
      let dishes: DishChoice[] = [];
      let prep: { lines: PrepLineView[] } | null = null;
      if (canOrder) {
        dishRequests.push(
          listedDishes(api).then(result => { dishes = result; }),
        );
      }
      if (isCook) {
        dishRequests.push(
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
      const results = await Promise.all(dishRequests);
      const templates = results[0] as Templates;
      this.setData({
        meal: presented, items, dishes, prep,
        householdId, householdName: household.name, userId: me.id,
        canOrder, canClaim, isCook, isInitiator, canManage, canServe, canCancel, templates,
        ready: true,
      });
    } catch (error) {
      this.setData({ error: errorMessage(error, '餐次读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  async addItem() {
    const { dishes, templates, mealId, busy } = this.data;
    if (busy || !dishes.length) return;
    const { api } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      await promptSubscriptions(api, templates, orderTemplates);
      const dish = await pickDish(dishes);
      const note = await showModal('补充备注', { editable: true, placeholder: '少辣、不放香菜等（可选）' });
      if (!note.confirmed) throw new Error('已取消');
      const text = note.value.trim();
      await api.request<OrderItemView>({ path: `/meals/${mealId}/items`, method: 'POST', data: { dishId: dish.id, ...(text ? { note: text } : {}) } });
      getApp<AppGlobal>().changes.touch('meals', 'dishes');
      wx.showToast({ title: '已提交', icon: 'success' });
      await this.load();
    } catch (error) {
      const message = errorMessage(error, '点单失败，请重试');
      if (message !== '已取消') this.setData({ error: message });
    } finally {
      this.setData({ busy: false });
    }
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
