import { z } from 'zod';
import { pageQuerySchema } from './pagination';
import type { Page } from './pagination';
import { ingredientSchema, recipeStepSchema } from './schemas';
import type { Ingredient } from './schemas';

/** Gallery limit per dish; the server answers a 10th image with 422 "最多 9 张图片". */
export const DISH_MAX_IMAGES = 9;
export const DISH_NAME_MAX = 30;
export const DISH_DESCRIPTION_MAX = 2000;
export const DISH_INGREDIENTS_MAX = 50;
export const DISH_STEPS_MAX = 30;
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
 */
export const dishBodySchema = z.object({
  name: z.string().trim().min(1).max(DISH_NAME_MAX),
  description: z.string().trim().max(DISH_DESCRIPTION_MAX).default(''),
  imageIds: z.array(z.uuid()).default([]),
  ingredients: z.array(ingredientSchema).max(DISH_INGREDIENTS_MAX).default([]),
  steps: z.array(recipeStepSchema).max(DISH_STEPS_MAX).default([]),
});
export type DishBody = z.input<typeof dishBodySchema>;

/** PUT /dishes/:id/listing */
export const dishListingBodySchema = z.object({ listing: z.enum(['listed', 'unlisted']) });

export const DISH_SORTS = ['newest', 'rating', 'recentlyOrdered'] as const;
/** GET /dishes?q=&sort=&cursor=&limit= */
export const dishListQuerySchema = pageQuerySchema.extend({
  q: z.string().trim().max(DISH_NAME_MAX).optional(),
  sort: z.enum(DISH_SORTS).default('newest'),
});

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
}

/** Display text of an ingredient amount: "300 克", "2", or "适量" when neither quantity nor unit is given. */
export function ingredientAmount({ quantity, unit }: Ingredient): string {
  const text = [quantity, unit].filter(Boolean).join(' ');
  return text === '' ? '适量' : text;
}
