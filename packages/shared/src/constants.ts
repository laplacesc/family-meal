// Runtime values the mini program bundles, exported as `@family-meal/shared/constants`. Keep this module free of
// zod (and of imports that pull it in): any page importing it would otherwise ship the whole validator.
export const MEAL_SLOTS = ['breakfast', 'lunch', 'dinner'] as const;
export type MealSlot = (typeof MEAL_SLOTS)[number];
/** The one source of slot labels: mini-program pages and subscription-message payloads both use it. */
export const MEAL_SLOT_LABELS: Record<MealSlot, string> = { breakfast: '早饭', lunch: '午饭', dinner: '晚饭' };

export const MEAL_DEFAULT_TIMES: Record<MealSlot, string> = {
  breakfast: '07:30',
  lunch: '12:00',
  dinner: '18:30',
};

export const PAGE_SIZE_DEFAULT = 20;
export const PAGE_SIZE_MAX = 50;

/** Bounds of the home screen highlights (GET /meals/home). */
export const HOME_REJECTED_WINDOW_DAYS = 7;
export const HOME_LIST_LIMIT = 10;

/** Gallery limit per dish; the server answers a 10th image with 422 "最多 9 张图片". */
export const DISH_MAX_IMAGES = 9;
export const DISH_NAME_MAX = 30;
export const DISH_DESCRIPTION_MAX = 2000;
export const DISH_INGREDIENTS_MAX = 50;
export const DISH_STEPS_MAX = 30;

/** Seeded once into every household, in this order; afterwards they are ordinary, editable categories. */
export const DEFAULT_DISH_CATEGORIES = ['主食', '点心', '汤羹', '素菜', '荤菜', '饮品'] as const;
export const DISH_CATEGORY_NAME_MAX = 10;
export const DISH_CATEGORIES_MAX = 30;
/** `GET /dishes?categoryId=uncategorized` lists dishes filed under no category. */
export const UNCATEGORIZED = 'uncategorized';

/** Display text of an ingredient amount: "300 克", "2", or "适量" when neither quantity nor unit is given. */
export function ingredientAmount({ quantity, unit }: { quantity?: string; unit?: string }): string {
  const text = [quantity, unit].filter(Boolean).join(' ');
  return text === '' ? '适量' : text;
}
