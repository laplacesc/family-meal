import { z } from 'zod';
import {
  DISH_CATEGORY_NAME_MAX,
  DISH_DESCRIPTION_MAX,
  DISH_INGREDIENTS_MAX,
  DISH_NAME_MAX,
  DISH_STEPS_MAX,
  UNCATEGORIZED,
} from './constants';
import { pageQuerySchema } from './pagination';
import type { Page } from './pagination';
import { ingredientSchema, recipeStepSchema } from './schemas';
import type { Ingredient } from './schemas';

/** Formats media_check_async accepts as images (webp is not one of them). */
export const IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/bmp'] as const;

export const IMAGE_PURPOSES = ['dish', 'avatar'] as const;
export type ImagePurpose = (typeof IMAGE_PURPOSES)[number];
/** uploading: ticket issued, not completed; checking: awaiting WeChat's verdict; pass / blocked: final. */
export type ImageCheckStatus = 'uploading' | 'checking' | 'pass' | 'blocked';

/** POST /uploads. `dish` needs X-Household-Id and cook duty; `avatar` only a login. */
export const createUploadBodySchema = z.object({
  purpose: z.enum(IMAGE_PURPOSES),
  contentType: z.enum(IMAGE_CONTENT_TYPES),
});

/** POST /uploads → 201. Send the file with `wx.uploadFile({url, formData: fields, name: 'file'})`, then POST /uploads/:imageId/complete. */
export interface UploadTicket {
  imageId: string;
  upload: { url: string; fields: Record<string, string> };
}

/** POST /uploads/:id/complete → 200 and GET /uploads/:id → 200 (uploader only). */
export interface UploadStatus {
  imageId: string;
  status: ImageCheckStatus;
  /** Signed for one hour; null while uploading. */
  url: string | null;
}

/**
 * POST /dishes and PUT /dishes/:id. `imageIds` is the ordered gallery (at most DISH_MAX_IMAGES, may be empty);
 * step images are referenced by `steps[].imageId`. Every image must be a completed dish upload of this household.
 * `categoryId`: a category of this household, null for none; omitted keeps the dish's current one (none on create).
 */
export const dishBodySchema = z.object({
  name: z.string().trim().min(1).max(DISH_NAME_MAX),
  description: z.string().trim().max(DISH_DESCRIPTION_MAX).default(''),
  imageIds: z.array(z.uuid()).default([]),
  ingredients: z.array(ingredientSchema).max(DISH_INGREDIENTS_MAX).default([]),
  steps: z.array(recipeStepSchema).max(DISH_STEPS_MAX).default([]),
  categoryId: z.uuid().nullable().optional(),
});
export type DishBody = z.input<typeof dishBodySchema>;

/** PUT /dishes/:id/listing */
export const dishListingBodySchema = z.object({ listing: z.enum(['listed', 'unlisted']) });

export const DISH_SORTS = ['newest', 'rating', 'recentlyOrdered'] as const;
/** GET /dishes?q=&sort=&categoryId=&cursor=&limit=; `categoryId` is a category id or UNCATEGORIZED, omitted for all. */
export const dishListQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().max(DISH_NAME_MAX).optional(),
  sort: z.enum(DISH_SORTS).default('newest'),
  categoryId: z.union([z.uuid(), z.literal(UNCATEGORIZED)]).optional(),
});

/** POST /dish-categories and PUT /dish-categories/:id (rename). */
export const dishCategoryBodySchema = z.object({ name: z.string().trim().min(1).max(DISH_CATEGORY_NAME_MAX) });
/** PUT /dish-categories/order: every category of the household exactly once, in the new order. */
export const dishCategoryOrderBodySchema = z.object({ categoryIds: z.array(z.uuid()).min(1) });
/** DELETE /dish-categories/:id?expectedDishCount=N: the count the cook confirmed; 409 when it no longer matches. */
export const dishCategoryDeleteQuerySchema = z.object({ expectedDishCount: z.coerce.number().int().min(0) });

export interface DishCategoryRef {
  id: string;
  name: string;
}

/** One entry of GET /dish-categories, POST → 201 and PUT /dish-categories/:id → 200. */
export interface DishCategory extends DishCategoryRef {
  /** Cooks only: dishes of any status filed under it; null for other members. */
  dishCount: number | null;
}

/** GET /dish-categories and PUT /dish-categories/order → 200, in household order. */
export interface DishCategoryListResponse {
  categories: DishCategory[];
}

/**
 * listed: has a published revision and is on the menu; unlisted: taken off the menu by a cook;
 * pending / blocked: never published, latest revision awaiting images / has a blocked image (cooks only).
 */
export type DishStatus = 'listed' | 'unlisted' | 'pending' | 'blocked';
export type DishRevisionStatus = 'pending' | 'approved' | 'blocked';

export interface DishImage {
  id: string;
  status: 'checking' | 'pass' | 'blocked';
  /** Signed for one hour. Only passed images are signed for everyone; others only for their uploader. */
  url: string | null;
}

export interface DishStep {
  text: string;
  image: DishImage | null;
}

export interface DishContent {
  revisionId: string;
  status: DishRevisionStatus;
  name: string;
  description: string;
  images: DishImage[];
  ingredients: Ingredient[];
  steps: DishStep[];
}

export interface DishRating {
  /** One decimal place. */
  average: number;
  count: number;
}

/**
 * GET /dishes, one page in `sort` order: newest first; rating by average then count (unrated last);
 * recentlyOrdered by last order time (never ordered last). Ties fall back to newest. Members only get `listed` dishes.
 */
export interface DishListResponse extends Page {
  dishes: DishSummary[];
}

export interface DishSummary {
  id: string;
  status: DishStatus;
  /** Published name; for cooks, the latest name while the dish was never published. */
  name: string;
  cover: DishImage | null;
  rating: DishRating | null;
  /** ISO 8601 */
  lastOrderedAt: string | null;
  /** Cooks only: status of the latest revision when it is not the published one, else null. */
  revisionStatus: Exclude<DishRevisionStatus, 'approved'> | null;
  category: DishCategoryRef | null;
}

/** GET /dishes/:id, POST /dishes → 201, PUT /dishes/:id, PUT /dishes/:id/listing. */
export interface DishDetail {
  id: string;
  status: DishStatus;
  authorId: string;
  /** What members see and order; null until the first revision is approved. */
  published: DishContent | null;
  /** Cooks only: the latest revision when it is not the published one (then always pending or blocked). */
  draft: DishContent | null;
  rating: DishRating | null;
  /** ISO 8601 */
  lastOrderedAt: string | null;
  category: DishCategoryRef | null;
}
