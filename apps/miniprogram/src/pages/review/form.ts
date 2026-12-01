import type { MealDetail, Review, UserProfile } from '@family-meal/shared';
import { MEAL_SLOT_LABELS } from '@family-meal/shared/constants';
import type { AppGlobal } from '../../app';
import { errorMessage, formatDate } from '../../services/format';

/** One word per star count, shown beside the star row. */
const ratingLabels = ['一般', '还行', '不错', '好吃', '绝了'];

Page({
  data: {
    loading: true,
    ready: false,
    busy: false,
    error: '',
    mealId: '',
    itemId: '',
    householdId: '',

    dishName: '',
    coverUrl: '',
    mealDate: '',
    slotLabel: '',
    ratingLabels,
    ratingIndex: 4,
    text: '',
    editing: false,
    reviewId: '',
    /** Textarea has focus: WXSS has no :focus-within, so the box border follows this. */
    focused: false,
  },

  onLoad(options) {
    this.setData({ mealId: options.mealId ?? '', itemId: options.itemId ?? '' });
  },

  onShow() { void this.load(); },

  async load(force = false) {
    if (this.data.busy && !force) return;
    const { api, households, session } = getApp<AppGlobal>();
    this.setData({ loading: true, ready: false, error: '' });
    try {
      const householdId = session.householdId;
      if (!householdId) throw new Error('请先从首页选择一个家庭');
      if (!this.data.mealId || !this.data.itemId) throw new Error('缺少餐次或订单项信息');
      const [household, me, meal] = await Promise.all([
        households.current(),
        api.request<UserProfile>({ path: '/me' }),
        api.request<MealDetail>({ path: `/meals/${this.data.mealId}` }),
      ]);
      if (!household) throw new Error('请先从首页选择一个家庭');
      const item = meal.items.find(order => order.id === this.data.itemId);
      if (!item) throw new Error('订单项不存在');
      if (item.ordererId !== me.id) throw new Error('只能评价自己点的菜');
      if (item.status !== 'completed') throw new Error('开饭后才能评价');
      const { reviews } = await api.request<{ reviews: Review[] }>({ path: `/dishes/${item.dishId}/reviews` });
      const existing = reviews.find(review => review.orderItemId === item.id);
      const own = existing && existing.author.id === me.id
        ? { id: existing.id, rating: existing.rating, text: existing.text ?? '' }
        : null;
      this.setData({
        ready: true, householdId, dishName: item.dishName, coverUrl: item.coverUrl ?? '',
        mealDate: formatDate(meal.date), slotLabel: MEAL_SLOT_LABELS[meal.slot],
        ratingIndex: (own?.rating ?? 5) - 1, text: own?.text ?? '',
        editing: own !== null, reviewId: own?.id ?? '',
      });
    } catch (error) {
      this.setData({ error: errorMessage(error, '读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  setRating(event: WechatMiniprogram.BaseEvent<Record<string, never>, { index: number }>) {
    if (this.data.busy) return;
    const ratingIndex = Number(event.currentTarget.dataset.index);
    if (ratingIndex >= 0 && ratingIndex < ratingLabels.length) this.setData({ ratingIndex });
  },
  setText(event: WechatMiniprogram.CustomEvent<{ value: string }>) {
    this.setData({ text: event.detail.value });
  },
  setFocused(event: WechatMiniprogram.CustomEvent) {
    this.setData({ focused: event.type === 'focus' });
  },

  async submit() {
    const { ready, busy, itemId, reviewId, ratingIndex, text } = this.data;
    if (!ready || busy) return;
    const { api, session } = getApp<AppGlobal>();
    this.setData({ busy: true, error: '' });
    try {
      if (session.householdId !== this.data.householdId) throw new Error('当前家庭已切换，请返回后重试');
      const rating = ratingIndex + 1;
      if (reviewId) {
        await api.request<Review>({ path: `/reviews/${reviewId}`, method: 'PUT', data: { rating, text: text.trim() } });
      } else {
        await api.request<Review>({ path: `/order-items/${itemId}/review`, method: 'POST', data: { rating, text: text.trim() } });
      }
      getApp<AppGlobal>().changes.touch('dishes');
      wx.showToast({ title: '已保存', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 600);
    } catch (error) {
      this.setData({ error: errorMessage(error, '保存失败，请重试') });
    } finally {
      this.setData({ busy: false });
    }
  },

  async remove() {
    const { reviewId, busy } = this.data;
    if (busy || !reviewId) return;
    const { api } = getApp<AppGlobal>();
    const confirmed = await new Promise<boolean>(resolve => {
      wx.showModal({
        title: '删除评价',
        content: '删除后无法恢复，确定删除这条评价吗？',
        confirmText: '删除',
        cancelText: '取消',
        success: result => resolve(result.confirm),
        fail: () => resolve(false),
      });
    });
    if (!confirmed) return;
    this.setData({ busy: true, error: '' });
    try {
      await api.request({ path: `/reviews/${reviewId}`, method: 'DELETE' });
      getApp<AppGlobal>().changes.touch('dishes');
      wx.showToast({ title: '已删除', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 600);
    } catch (error) {
      this.setData({ error: errorMessage(error, '删除失败，请重试') });
      this.setData({ busy: false });
    }
  },
});
