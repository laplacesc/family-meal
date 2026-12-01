import type { DishCategoryListResponse, DishListResponse, DishSummary, MealDetail, OrderItemView, UserProfile } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { ALL_CATEGORIES, CATEGORY_GONE, categoryParam, categoryTabs, emptyListText, isGoneCategory } from '../dish/category';
import { DISH_SORT_OPTIONS, orderRecencyFormatter, ratingSummary } from '../dish/model';
import type { DishSort, RatingSummary } from '../dish/model';
import { presentMeal } from './shared';
import type { MealCard } from './shared';
import { loadTemplates, orderTemplates, promptSubscriptions } from './subscriptions';
import type { Templates } from './subscriptions';

type Step = 'pick' | 'notes';
type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;

interface DishRow {
  id: string;
  name: string;
  coverUrl: string | null;
  rating: RatingSummary;
  lastOrdered: string;
  /** The user already has a live order for this dish in this meal. */
  ordered: boolean;
  selected: boolean;
}

interface PickedDish {
  id: string;
  name: string;
  coverUrl: string | null;
  note: string;
  editing: boolean;
}

const QUICK_NOTES = ['少辣', '不要香菜', '少油', '多放葱'];
const NOTE_MAX = 200;
const LIVE_ITEMS: readonly OrderItemView['status'][] = ['submitted', 'accepted'];

Page({
  data: {
    step: 'pick' as Step,
    loading: true,
    ready: false,
    error: '',
    mealId: '',
    householdId: '',
    meal: null as null | MealCard,
    timezone: '',
    query: '',
    sort: DISH_SORT_OPTIONS[0].value as DishSort,
    sortOptions: DISH_SORT_OPTIONS,
    /** Selected filter: ALL_CATEGORIES, a category id, or UNCATEGORIZED. */
    category: ALL_CATEGORIES,
    tabs: categoryTabs([]),
    emptyText: '',
    listLoading: false,
    listError: '',
    dishes: [] as DishRow[],
    nextCursor: null as string | null,
    loadingMore: false,
    moreError: '',
    picked: [] as PickedDish[],
    pickedNames: '',
    focusIndex: -1,
    quickNotes: QUICK_NOTES,
    noteMax: NOTE_MAX,
    submitting: false,
    submitError: '',
    templates: {} as Templates,
  },

  /** Dish ids with a live order by this user; those rows cannot be picked again. */
  ordered: new Set<string>(),
  listRequest: 0,

  onLoad(options) {
    this.setData({ mealId: options.id ?? '', householdId: options.householdId ?? '' });
    void this.load();
  },

  onReachBottom() {
    if (this.data.step === 'pick') void this.loadMore();
  },

  async load() {
    const { api, households: householdCache, session } = getApp<AppGlobal>();
    this.setData({ loading: true, ready: false, error: '' });
    try {
      const targetId = this.data.householdId;
      const [households, me, templates] = await Promise.all([
        householdCache.list(), api.request<UserProfile>({ path: '/me' }), loadTemplates(api),
      ]);
      if (targetId && session.householdId !== targetId) {
        if (!households.some(household => household.id === targetId)) throw new Error('你不是该家庭的成员');
        session.setHouseholdId(targetId);
      }
      const household = households.find(member => member.id === session.householdId);
      if (!household) throw new Error('请先从首页选择一个家庭');
      const meal = await api.request<MealDetail>({ path: `/meals/${this.data.mealId}` });
      if (meal.status !== 'pending_claim' && meal.status !== 'open') throw new Error('这顿饭已截单，不能再点菜');
      this.ordered = new Set(meal.items
        .filter(item => item.ordererId === me.id && LIVE_ITEMS.includes(item.status))
        .map(item => item.dishId));
      this.setData({ meal: presentMeal(meal, household.timezone), timezone: household.timezone, templates, ready: true });
      await this.loadDishes();
    } catch (error) {
      this.setData({ error: errorMessage(error, '读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  listPath() {
    const params = [`sort=${this.data.sort}`];
    const query = this.data.query.trim();
    if (query) params.push(`q=${encodeURIComponent(query)}`);
    return `/dishes?${params.join('&')}${categoryParam(this.data.category)}`;
  },

  toRows(dishes: readonly DishSummary[]): DishRow[] {
    const orderRecency = orderRecencyFormatter(this.data.timezone);
    const picked = new Set(this.data.picked.map(dish => dish.id));
    return dishes.filter(dish => dish.status === 'listed').map(dish => ({
      id: dish.id,
      name: dish.name,
      coverUrl: dish.cover?.url ?? null,
      rating: ratingSummary(dish.rating),
      lastOrdered: orderRecency(dish.lastOrderedAt),
      ordered: this.ordered.has(dish.id),
      selected: picked.has(dish.id),
    }));
  },

  /** First page for the current search, sort and category; a newer one discards an older response. */
  async loadDishes() {
    const request = ++this.listRequest;
    const path = this.listPath();
    this.setData({ listLoading: true, listError: '', moreError: '' });
    try {
      const { api } = getApp<AppGlobal>();
      const [{ categories }, page] = await Promise.all([
        api.request<DishCategoryListResponse>({ path: '/dish-categories' }),
        api.request<DishListResponse>({ path }),
      ]);
      if (request !== this.listRequest) return;
      const tabs = categoryTabs(categories);
      const { category, query } = this.data;
      if (!tabs.some(tab => tab.id === category)) {
        this.categoryGone();
        return;
      }
      this.setData({
        tabs,
        emptyText: emptyListText(query, category, tabs, '还没有可点的菜'),
        dishes: this.toRows(page.dishes),
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      if (request !== this.listRequest) return;
      if (isGoneCategory(this.data.category, error)) this.categoryGone();
      else this.setData({ listError: errorMessage(error, '菜品读取失败，请重试') });
    } finally {
      if (request === this.listRequest) this.setData({ listLoading: false });
    }
  },

  async loadMore() {
    const { nextCursor: cursor, loadingMore, listLoading } = this.data;
    if (!cursor || loadingMore || listLoading) return;
    const request = this.listRequest;
    this.setData({ loadingMore: true, moreError: '' });
    try {
      const page = await getApp<AppGlobal>().api.request<DishListResponse>({
        path: `${this.listPath()}&cursor=${encodeURIComponent(cursor)}`,
      });
      if (request !== this.listRequest) return;
      this.setData({ dishes: [...this.data.dishes, ...this.toRows(page.dishes)], nextCursor: page.nextCursor });
    } catch (error) {
      if (request !== this.listRequest) return;
      if (isGoneCategory(this.data.category, error)) this.categoryGone();
      else this.setData({ moreError: errorMessage(error, '读取失败') });
    } finally {
      this.setData({ loadingMore: false });
    }
  },

  onQueryInput(event: WechatMiniprogram.Input) { this.setData({ query: event.detail.value }); },
  onSearch() { void this.loadDishes(); },
  onClearQuery() {
    this.setData({ query: '' });
    void this.loadDishes();
  },
  onSortChange(event: TapEvent) {
    const sort = event.currentTarget.dataset.value as DishSort;
    if (sort === this.data.sort) return;
    this.setData({ sort });
    void this.loadDishes();
  },
  /** Picks and their notes live in `picked`, so switching categories keeps them. */
  onCategoryChange(event: TapEvent) {
    const category = event.currentTarget.dataset.id;
    if (category === undefined || category === this.data.category) return;
    this.setData({ category });
    void this.loadDishes();
  },

  /** The category being browsed was deleted by a cook: say so and show every dish. */
  categoryGone() {
    wx.showToast({ title: CATEGORY_GONE, icon: 'none' });
    this.setData({ category: ALL_CATEGORIES });
    void this.loadDishes();
  },

  setPicked(picked: PickedDish[]) {
    this.setData({ picked, pickedNames: picked.map(dish => dish.name).join('、') });
  },

  onToggleDish(event: TapEvent) {
    const index = Number(event.currentTarget.dataset.index);
    const row = this.data.dishes[index];
    if (!row || row.ordered) return;
    const selected = !row.selected;
    this.setData({ [`dishes[${index}].selected`]: selected });
    this.setPicked(selected
      ? [...this.data.picked, { id: row.id, name: row.name, coverUrl: row.coverUrl, note: '', editing: false }]
      : this.data.picked.filter(dish => dish.id !== row.id));
  },

  onNext() {
    if (!this.data.picked.length) return;
    this.setData({ step: 'notes', submitError: '', focusIndex: -1 });
    wx.setNavigationBarTitle({ title: '确认点单' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },

  onBackToPick() {
    // Rows reflect removals made on the notes step.
    const picked = new Set(this.data.picked.map(dish => dish.id));
    this.setData({
      step: 'pick',
      dishes: this.data.dishes.map(row => ({ ...row, selected: picked.has(row.id) })),
    });
    wx.setNavigationBarTitle({ title: '我要点菜' });
  },

  onOpenNote(event: TapEvent) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`picked[${index}].editing`]: true, focusIndex: index });
  },

  onNoteFocus(event: TapEvent) { this.setData({ focusIndex: Number(event.currentTarget.dataset.index) }); },

  onNoteInput(event: WechatMiniprogram.Input) {
    const index = Number((event.currentTarget.dataset as Record<string, string>).index);
    this.setData({ [`picked[${index}].note`]: event.detail.value });
  },

  /** Appends the chip to the note being edited; the chips only show while a note is open. */
  onQuickNote(event: TapEvent) {
    const { picked, focusIndex } = this.data;
    const dish = picked[focusIndex];
    if (!dish) return;
    const text = event.currentTarget.dataset.text ?? '';
    const current = dish.note.trim();
    if (current.split(/[，,、\s]+/).includes(text)) return;
    const note = (current ? `${current}，${text}` : text).slice(0, NOTE_MAX);
    this.setData({ [`picked[${focusIndex}].note`]: note });
  },

  onRemovePicked(event: TapEvent) {
    const index = Number(event.currentTarget.dataset.index);
    const picked = this.data.picked.filter((_, at) => at !== index);
    this.setPicked(picked);
    this.setData({ focusIndex: -1 });
    if (!picked.length) this.onBackToPick();
  },

  /** One request per dish; the dishes that went through leave the list, so a retry only sends the rest. */
  async onSubmit() {
    const { picked, mealId, templates, submitting } = this.data;
    if (submitting || !picked.length) return;
    const { api, changes } = getApp<AppGlobal>();
    this.setData({ submitting: true, submitError: '' });
    // Must run before the first await so the subscription prompt counts as tap-initiated.
    const prompt = promptSubscriptions(api, templates, orderTemplates);
    let remaining = picked;
    try {
      await prompt;
      for (const dish of picked) {
        const note = dish.note.trim();
        await api.request<OrderItemView>({
          path: `/meals/${mealId}/items`, method: 'POST', data: { dishId: dish.id, ...(note ? { note } : {}) },
        });
        remaining = remaining.filter(entry => entry.id !== dish.id);
      }
    } catch (error) {
      const failed = remaining[0];
      const message = errorMessage(error, '点单失败，请重试');
      this.setData({ submitError: failed ? `${failed.name}：${message}` : message });
    } finally {
      if (remaining.length < picked.length) changes.touch('meals', 'dishes');
      this.setPicked(remaining);
      this.setData({ submitting: false });
    }
    if (remaining.length) return;
    wx.showToast({ title: `已点 ${picked.length} 道`, icon: 'success' });
    setTimeout(() => wx.navigateBack(), 600);
  },
});
