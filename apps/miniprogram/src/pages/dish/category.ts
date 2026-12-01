import type { DishCategoryRef } from '@family-meal/shared';
import { UNCATEGORIZED } from '@family-meal/shared/constants';

/** Filter value for 「全部」: no `categoryId` in the query. */
export const ALL_CATEGORIES = '';

export const CATEGORY_GONE = '该分类已不存在，已回到「全部」';

export interface CategoryTab {
  id: string;
  name: string;
  /** 「未分类」 reads quieter than the household's own categories. */
  muted: boolean;
}

/** 全部 → the household's categories in their saved order → 未分类. */
export function categoryTabs(categories: readonly DishCategoryRef[]): CategoryTab[] {
  return [
    { id: ALL_CATEGORIES, name: '全部', muted: false },
    ...categories.map(({ id, name }) => ({ id, name, muted: false })),
    { id: UNCATEGORIZED, name: '未分类', muted: true },
  ];
}

/** Query parameter to append to `/dishes?…` for the selected filter. */
export function categoryParam(filter: string): string {
  return filter === ALL_CATEGORIES ? '' : `&categoryId=${encodeURIComponent(filter)}`;
}

/** Status of an `ApiError`. Each page bundles its own copy of the class, so `instanceof` cannot be used. */
export function apiStatus(error: unknown): number | null {
  return error instanceof Error && error.name === 'ApiError' && 'status' in error && typeof error.status === 'number'
    ? error.status
    : null;
}

/** `GET /dishes` answers 404 for a category that no longer exists. */
export function isGoneCategory(filter: string, error: unknown): boolean {
  return filter !== ALL_CATEGORIES && filter !== UNCATEGORIZED && apiStatus(error) === 404;
}

/** Empty-list text for the current search and filter; `nothing` is the text for an unfiltered empty list. */
export function emptyListText(query: string, filter: string, tabs: readonly CategoryTab[], nothing: string): string {
  if (query.trim()) return '没有找到匹配的菜品';
  if (filter === ALL_CATEGORIES) return nothing;
  if (filter === UNCATEGORIZED) return '没有未分类的菜品';
  const tab = tabs.find(entry => entry.id === filter);
  return tab ? `「${tab.name}」里还没有菜` : nothing;
}
