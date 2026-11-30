import type { DishListResponse, DishSummary } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import type { ListSnapshot } from '../../services/changes';
import { errorMessage } from '../../services/format';
import {
  DISH_SORT_OPTIONS,
  DISH_STATUS_TEXT,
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
  /** Whether the dish has any reviews; unrated dishes skip the star. */
  rated: boolean;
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
    nextCursor: null as string | null,
    loadingMore: false,
    moreError: '',
  },

  /** In-flight first-page request and the query it was made for; see load(). */
  inflight: null as { key: string; promise: Promise<void> } | null,
  /** What the shown list was loaded from; null until the first page loads. */
  loaded: null as ListSnapshot | null,

  /** Keeps the pages already scrolled through unless something changed since they loaded. */
  onShow() {
    if (getApp<AppGlobal>().changes.isStale('dishes', this.loaded)) void this.load();
  },

  onReachBottom() {
    void this.loadMore();
  },

  onPullDownRefresh() {
    void this.load().finally(() => wx.stopPullDownRefresh());
  },

  onRetry() {
    void this.load();
  },

  /** A repeat call for the same query joins the request in flight; a new search or sort starts its own. */
  load(): Promise<void> {
    const key = this.listPath();
    if (this.inflight?.key !== key) {
      const promise: Promise<void> = this.fetchFirstPage(key).finally(() => {
        if (this.inflight?.promise === promise) this.inflight = null;
      });
      this.inflight = { key, promise };
    }
    return this.inflight.promise;
  },

  async fetchFirstPage(path: string) {
    const snapshot = getApp<AppGlobal>().changes.snapshot('dishes');
    this.setData({ loading: !this.data.ready, error: '' });
    try {
      const [household, page] = await Promise.all([
        getApp<AppGlobal>().households.current(),
        getApp<AppGlobal>().api.request<DishListResponse>({ path }),
      ]);
      if (this.listPath() !== path) return; // superseded by a newer search or sort
      this.loaded = snapshot;
      this.setData({
        ready: true,
        isCook: household?.isCook ?? false,
        dishes: page.dishes.map((dish) => this.toCard(dish)),
        nextCursor: page.nextCursor,
        moreError: '',
      });
    } catch (error) {
      if (this.listPath() === path) {
        this.loaded = null;
        this.setData({ ready: false, error: errorMessage(error) });
      }
    } finally {
      if (this.listPath() === path) this.setData({ loading: false });
    }
  },

  async loadMore() {
    const cursor = this.data.nextCursor;
    if (!cursor || this.inflight || this.data.loadingMore) return;
    const path = this.listPath();
    this.setData({ loadingMore: true, moreError: '' });
    try {
      const page = await getApp<AppGlobal>().api.request<DishListResponse>({
        path: `${path}&cursor=${encodeURIComponent(cursor)}`,
      });
      if (this.data.nextCursor !== cursor || this.listPath() !== path) return;
      this.setData({
        dishes: [...this.data.dishes, ...page.dishes.map((dish) => this.toCard(dish))],
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      this.setData({ moreError: errorMessage(error) });
    } finally {
      this.setData({ loadingMore: false });
    }
  },

  listPath(): string {
    const query = this.data.query.trim();
    const params: string[] = [];
    if (query) params.push(`q=${encodeURIComponent(query)}`);
    params.push(`sort=${this.data.sort}`);
    return `/dishes?${params.join('&')}`;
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
      rated: dish.rating !== null,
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
