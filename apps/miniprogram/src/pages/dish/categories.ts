import type { DishCategory, DishCategoryListResponse } from '@family-meal/shared';
import { DISH_CATEGORIES_MAX, DISH_CATEGORY_NAME_MAX } from '@family-meal/shared/constants';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { showModal } from '../../services/modal';
import { apiStatus } from './category';

type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;

interface CategoryRow {
  id: string;
  name: string;
  dishCount: number;
}

const CHILI = '#b8432f';

function toRows(categories: readonly DishCategory[]): CategoryRow[] {
  return categories.map(({ id, name, dishCount }) => ({ id, name, dishCount: dishCount ?? 0 }));
}

/** Trimmed name, or null after telling the user why it cannot be used. */
function checkedName(raw: string): string | null {
  const name = raw.trim();
  if (!name) {
    wx.showToast({ title: '请填写分类名称', icon: 'none' });
    return null;
  }
  if ([...name].length > DISH_CATEGORY_NAME_MAX) {
    wx.showToast({ title: `分类名称最多 ${DISH_CATEGORY_NAME_MAX} 个字`, icon: 'none' });
    return null;
  }
  return name;
}

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    categories: [] as CategoryRow[],
    newName: '',
    nameMax: DISH_CATEGORY_NAME_MAX,
    categoriesMax: DISH_CATEGORIES_MAX,
    /** Moved locally but not saved yet. */
    orderDirty: false,
    busy: false,
  },

  onLoad() {
    void this.load();
  },

  onRetry() {
    void this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const { api, households } = getApp<AppGlobal>();
      const household = await households.current();
      if (!household?.isCook) throw new Error('开启厨师身份后才能管理分类');
      const { categories } = await api.request<DishCategoryListResponse>({ path: '/dish-categories' });
      this.setData({ ready: true, categories: toRows(categories) });
      this.setOrderDirty(false);
    } catch (error) {
      this.setData({ ready: false, error: errorMessage(error, '读取失败，请重试') });
    } finally {
      this.setData({ loading: false });
    }
  },

  /** Asks before leaving with an unsaved order. */
  setOrderDirty(orderDirty: boolean) {
    if (orderDirty === this.data.orderDirty) return;
    this.setData({ orderDirty });
    if (orderDirty) wx.enableAlertBeforeUnload({ message: '排序还没有保存，确定离开吗？' });
    else wx.disableAlertBeforeUnload();
  },

  /** Every category write changes what the dish lists show. */
  touched() {
    getApp<AppGlobal>().changes.touch('dishes');
  },

  /** Runs one write at a time; a failure is shown as a toast. */
  async write(action: () => Promise<void>) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await action();
    } catch (error) {
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  /** The categories changed under the user (another cook): show the latest list. */
  async refreshAfterConflict(message: string) {
    await showModal('分类已有变化', { content: message, confirmText: '知道了' });
    await this.load();
  },

  onNewNameInput(event: WechatMiniprogram.Input) {
    this.setData({ newName: event.detail.value });
  },

  onAdd() {
    const name = checkedName(this.data.newName);
    if (!name) return;
    void this.write(async () => {
      const created = await getApp<AppGlobal>().api.request<DishCategory>({
        path: '/dish-categories', method: 'POST', data: { name },
      });
      this.touched();
      // The server appends it last; an unsaved local order keeps its place for the others.
      this.setData({ newName: '', categories: [...this.data.categories, ...toRows([created])] });
      wx.showToast({ title: '已添加', icon: 'success' });
    });
  },

  onMove(event: TapEvent) {
    const index = Number(event.currentTarget.dataset.index);
    const target = event.currentTarget.dataset.dir === 'up' ? index - 1 : index + 1;
    const rows = [...this.data.categories];
    if (!rows[index] || !rows[target]) return;
    [rows[index], rows[target]] = [rows[target]!, rows[index]!];
    this.setData({ categories: rows });
    this.setOrderDirty(true);
  },

  onSaveOrder() {
    void this.write(async () => {
      try {
        const { categories } = await getApp<AppGlobal>().api.request<DishCategoryListResponse>({
          path: '/dish-categories/order', method: 'PUT', data: { categoryIds: this.data.categories.map(row => row.id) },
        });
        this.touched();
        this.setData({ categories: toRows(categories) });
        this.setOrderDirty(false);
        wx.showToast({ title: '已保存排序', icon: 'success' });
      } catch (error) {
        if (apiStatus(error) !== 409) throw error;
        await this.refreshAfterConflict(`${errorMessage(error)}。已显示最新分类，请重新调整顺序。`);
      }
    });
  },

  async onRename(event: TapEvent) {
    const row = this.data.categories[Number(event.currentTarget.dataset.index)];
    if (!row || this.data.busy) return;
    const result = await showModal('修改分类名称', {
      editable: true, content: row.name, placeholder: `最多 ${DISH_CATEGORY_NAME_MAX} 个字`,
    });
    if (!result.confirmed) return;
    const name = checkedName(result.value);
    if (!name || name === row.name) return;
    await this.write(async () => {
      try {
        const renamed = await getApp<AppGlobal>().api.request<DishCategory>({
          path: `/dish-categories/${row.id}`, method: 'PUT', data: { name },
        });
        this.touched();
        this.setData({ categories: this.data.categories.map(entry => entry.id === row.id ? toRows([renamed])[0]! : entry) });
      } catch (error) {
        if (apiStatus(error) !== 404) throw error;
        await this.refreshAfterConflict(errorMessage(error));
      }
    });
  },

  async onDelete(event: TapEvent) {
    const row = this.data.categories[Number(event.currentTarget.dataset.index)];
    if (row && !this.data.busy) await this.confirmDelete(row);
  },

  /** Shows how many dishes become uncategorized; a count that changed meanwhile asks again. */
  async confirmDelete(row: CategoryRow) {
    const result = await showModal(`删除「${row.name}」？`, {
      content: row.dishCount > 0
        ? `这 ${row.dishCount} 道菜将变为未分类，不会删除菜品，历史订单和评价也不受影响。`
        : '这个分类下没有菜品。',
      confirmText: '删除',
      confirmColor: CHILI,
    });
    if (!result.confirmed) return;
    let recount: CategoryRow | null = null;
    await this.write(async () => {
      try {
        await getApp<AppGlobal>().api.request<void>({
          path: `/dish-categories/${row.id}?expectedDishCount=${row.dishCount}`, method: 'DELETE',
        });
        this.touched();
        this.setData({ categories: this.data.categories.filter(entry => entry.id !== row.id) });
        wx.showToast({ title: '已删除', icon: 'success' });
      } catch (error) {
        const status = apiStatus(error);
        if (status === 404) {
          await this.refreshAfterConflict(errorMessage(error));
        } else if (status === 409) {
          // The dish count changed: take the fresh count from the server and confirm again.
          const { categories } = await getApp<AppGlobal>().api.request<DishCategoryListResponse>({ path: '/dish-categories' });
          const fresh = categories.find(category => category.id === row.id);
          recount = fresh ? toRows([fresh])[0]! : null;
          this.setData({
            categories: recount
              ? this.data.categories.map(entry => entry.id === row.id ? recount! : entry)
              : this.data.categories.filter(entry => entry.id !== row.id),
          });
        } else {
          throw error;
        }
      }
    });
    if (recount) await this.confirmDelete(recount);
  },
});
