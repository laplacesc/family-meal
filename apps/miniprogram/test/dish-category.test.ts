import { UNCATEGORIZED } from '@family-meal/shared/constants';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/services/api';
import { ALL_CATEGORIES, categoryParam, categoryTabs, emptyListText, isGoneCategory } from '../src/pages/dish/category';

const SOUP = '6f1c4c55-0e6e-4f53-9d4b-3b0d6b8d9a10';

describe('dish category filter', () => {
  it('lists 全部, then the household order, then 未分类', () => {
    const tabs = categoryTabs([{ id: SOUP, name: '汤羹' }, { id: 'b', name: '主食' }]);
    expect(tabs.map(tab => [tab.id, tab.name])).toEqual([
      [ALL_CATEGORIES, '全部'], [SOUP, '汤羹'], ['b', '主食'], [UNCATEGORIZED, '未分类'],
    ]);
  });

  it('adds categoryId only when a filter is picked', () => {
    expect(categoryParam(ALL_CATEGORIES)).toBe('');
    expect(categoryParam(UNCATEGORIZED)).toBe('&categoryId=uncategorized');
    expect(categoryParam(SOUP)).toBe(`&categoryId=${SOUP}`);
  });

  it('treats a 404 for a picked category as deleted, but not for 全部 or 未分类', () => {
    // Pages bundle their own copy of ApiError, so the check must not rely on instanceof.
    const copy = Object.assign(new Error('分类不存在，请刷新后重试'), { name: 'ApiError', status: 404 });
    expect(isGoneCategory(SOUP, copy)).toBe(true);
    expect(isGoneCategory(SOUP, new ApiError(404, 'NOT_FOUND', 'x'))).toBe(true);
    expect(isGoneCategory(SOUP, new ApiError(500, null, 'x'))).toBe(false);
    expect(isGoneCategory(SOUP, new Error('offline'))).toBe(false);
    expect(isGoneCategory(ALL_CATEGORIES, copy)).toBe(false);
    expect(isGoneCategory(UNCATEGORIZED, copy)).toBe(false);
  });

  it('explains an empty list by search first, then by filter', () => {
    const tabs = categoryTabs([{ id: SOUP, name: '饮品' }]);
    expect(emptyListText('排骨', SOUP, tabs, '还没有菜品')).toBe('没有找到匹配的菜品');
    expect(emptyListText('', SOUP, tabs, '还没有菜品')).toBe('「饮品」里还没有菜');
    expect(emptyListText('', UNCATEGORIZED, tabs, '还没有菜品')).toBe('没有未分类的菜品');
    expect(emptyListText('', ALL_CATEGORIES, tabs, '还没有菜品')).toBe('还没有菜品');
  });
});
