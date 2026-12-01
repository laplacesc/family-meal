import type { DishCategoryListResponse, DishListResponse, DishStatus, DishSummary } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import type { ListSnapshot } from '../../services/changes';
import { errorMessage } from '../../services/format';
import { ALL_CATEGORIES, CATEGORY_GONE, categoryParam, categoryTabs, emptyListText, isGoneCategory } from './category';
import {
  DISH_SORT_OPTIONS,
  DISH_STATUS_TEXT,
  orderRecencyFormatter,
  ratingSummary,
  revisionStatusText,
  type DishSort,
  type RatingSummary,
} from './model';

interface DishCard {
  id: string;
  name: string;
  coverUrl: string | null;
  rating: RatingSummary;
  lastOrdered: string;
  badge: string;
  badgeStatus: Exclude<DishStatus, 'listed'> | null;
}

type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    query: '',
    sort: DISH_SORT_OPTIONS[0].value as DishSort,
    sortOptions: DISH_SORT_OPTIONS,
    dishes: [] as DishCard[],
    isCook: false,
    timezone: '',
    /** Selected filter: ALL_CATEGORIES, a category id, or UNCATEGORIZED. */
    category: ALL_CATEGORIES,
    tabs: categoryTabs([]),
    emptyText: '',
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

  /** A repeat call for the same query joins the request in flight; a new search, sort or category starts its own. */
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
    const { api, changes, households } = getApp<AppGlobal>();
    const snapshot = changes.snapshot('dishes');
    this.setData({ loading: !this.data.ready, error: '' });
    try {
      const [household, { categories }, page] = await Promise.all([
        households.current(),
        api.request<DishCategoryListResponse>({ path: '/dish-categories' }),
        api.request<DishListResponse>({ path }),
      ]);
      if (this.listPath() !== path) return; // superseded by a newer search, sort or category
      if (!household) throw new Error('请先从首页选择一个家庭');
      const tabs = categoryTabs(categories);
      const { category, query } = this.data;
      // The dishes may have loaded just before the category was deleted.
      if (!tabs.some(tab => tab.id === category)) {
        this.categoryGone();
        return;
      }
      const dishes = this.toCards(page.dishes, household.timezone);
      this.loaded = snapshot;
      this.setData({
        ready: true,
        isCook: household.isCook,
        timezone: household.timezone,
        tabs,
        emptyText: emptyListText(query, category, tabs, '还没有菜品'),
        dishes,
        nextCursor: page.nextCursor,
        moreError: '',
      });
    } catch (error) {
      if (this.listPath() !== path) return;
      if (isGoneCategory(this.data.category, error)) {
        this.categoryGone();
        return;
      }
      this.loaded = null;
      this.setData({ ready: false, error: errorMessage(error) });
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
        dishes: [...this.data.dishes, ...this.toCards(page.dishes, this.data.timezone)],
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      if (this.listPath() !== path) return;
      if (isGoneCategory(this.data.category, error)) this.categoryGone();
      else this.setData({ moreError: errorMessage(error) });
    } finally {
      this.setData({ loadingMore: false });
    }
  },

  listPath(): string {
    const query = this.data.query.trim();
    const params: string[] = [];
    if (query) params.push(`q=${encodeURIComponent(query)}`);
    params.push(`sort=${this.data.sort}`);
    return `/dishes?${params.join('&')}${categoryParam(this.data.category)}`;
  },

  toCards(dishes: DishSummary[], timezone: string): DishCard[] {
    const orderRecency = orderRecencyFormatter(timezone);
    return dishes.map((dish) => {
      const badgeStatus = dish.status === 'listed' ? dish.revisionStatus : dish.status;
      const badge = dish.status === 'listed' && dish.revisionStatus
        ? revisionStatusText(dish.revisionStatus)
        : dish.status !== 'listed' ? DISH_STATUS_TEXT[dish.status] : '';
      return {
        id: dish.id,
        name: dish.name,
        coverUrl: dish.cover?.url ?? null,
        rating: ratingSummary(dish.rating),
        lastOrdered: orderRecency(dish.lastOrderedAt),
        badge,
        badgeStatus,
      };
    });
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

  onCategoryChange(event: TapEvent) {
    const category = event.currentTarget.dataset.id;
    if (category === undefined || category === this.data.category) return;
    this.setData({ category });
    void this.load();
  },

  onManageCategories() {
    wx.navigateTo({ url: '/pages/dish/categories' });
  },

  /** The category being browsed was deleted by a cook: say so and show every dish. */
  categoryGone() {
    wx.showToast({ title: CATEGORY_GONE, icon: 'none' });
    this.setData({ category: ALL_CATEGORIES });
    void this.load();
  },
});
