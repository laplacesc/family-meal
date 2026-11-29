import type { DishSummary } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import {
  DISH_SORT_OPTIONS,
  DISH_STATUS_TEXT,
  errorMessage,
  formatDateTime,
  ratingText,
  revisionStatusText,
  type DishSort,
} from './model';

interface DishCard {
  id: string;
  name: string;
  coverUrl: string | null;
  rating: string;
  lastOrdered: string;
  badge: string;
}

type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    query: '',
    sort: 'newest' as DishSort,
    sortOptions: DISH_SORT_OPTIONS,
    dishes: [] as DishCard[],
    isCook: false,
  },

  onLoad() {
    void this.load();
  },

  onPullDownRefresh() {
    void this.load().finally(() => wx.stopPullDownRefresh());
  },

  onRetry() {
    void this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const api = getApp<AppGlobal>().api;
      const householdId = getApp<AppGlobal>().session.householdId;
      const [households, dishes] = await Promise.all([
        api.request<{ households: Array<{ id: string; isCook: boolean }> }>({ path: '/households' }),
        this.fetchDishes(),
      ]);
      const isCook = households.households.find((household) => household.id === householdId)?.isCook ?? false;
      this.setData({
        loading: false,
        ready: true,
        isCook,
        dishes: dishes.map((dish) => this.toCard(dish)),
      });
    } catch (error) {
      this.setData({ loading: false, ready: false, error: errorMessage(error) });
    }
  },

  async fetchDishes(): Promise<DishSummary[]> {
    const query = this.data.query.trim();
    const params: string[] = [];
    if (query) params.push(`q=${encodeURIComponent(query)}`);
    params.push(`sort=${this.data.sort}`);
    const body = await getApp<AppGlobal>().api.request<{ dishes: DishSummary[] }>({
      path: `/dishes?${params.join('&')}`,
    });
    return body.dishes;
  },

  toCard(dish: DishSummary): DishCard {
    let badge = '';
    if (dish.status === 'listed' && dish.revisionStatus) badge = revisionStatusText(dish.revisionStatus);
    else if (dish.status !== 'listed') badge = DISH_STATUS_TEXT[dish.status];
    return {
      id: dish.id,
      name: dish.name,
      coverUrl: dish.cover?.url ?? null,
      rating: ratingText(dish.rating),
      lastOrdered: dish.lastOrderedAt ? `最近点单 ${formatDateTime(dish.lastOrderedAt)}` : '',
      badge,
    };
  },

  onQueryInput(event: WechatMiniprogram.Input) {
    this.setData({ query: event.detail.value });
  },

  onSearch() {
    void this.load();
  },

  onClearQuery() {
    this.setData({ query: '' });
    void this.load();
  },

  onSortChange(event: TapEvent) {
    const value = event.currentTarget.dataset.value as DishSort | undefined;
    if (!value || value === this.data.sort) return;
    this.setData({ sort: value });
    void this.load();
  },

  onOpenDish(event: TapEvent) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/dish/detail?id=${encodeURIComponent(id)}` });
  },

  onCreate() {
    wx.navigateTo({ url: '/pages/dish/edit' });
  },
});
