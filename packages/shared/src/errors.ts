export const ERROR_CODES = {
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  CONTENT_REJECTED: 'CONTENT_REJECTED',
  MODERATION_UNAVAILABLE: 'MODERATION_UNAVAILABLE',
  MEAL_LOCKED: 'MEAL_LOCKED',
  NOT_MEAL_COOK: 'NOT_MEAL_COOK',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
export interface ErrorResponse {
  /** `details` carries machine-readable context for a few errors (e.g. the pending items blocking a meal lock). */
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}
