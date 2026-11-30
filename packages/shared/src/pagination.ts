import { z } from 'zod';

export const PAGE_SIZE_DEFAULT = 20;
export const PAGE_SIZE_MAX = 50;

/** `?cursor=&limit=` on list endpoints; pass back `nextCursor` unchanged to get the following page. */
export const pageQuerySchema = z.object({
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).default(PAGE_SIZE_DEFAULT),
});

export interface Page {
  /** Opaque; null on the last page. */
  nextCursor: string | null;
}
