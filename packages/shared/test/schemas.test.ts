import { expect, it } from 'vitest';
import { ingredientSchema, recipeStepSchema } from '../src/schemas';

it('requires a non-blank ingredient name and allows an unspecified amount', () => {
  expect(ingredientSchema.safeParse({ quantity: '1' }).success).toBe(false);
  expect(ingredientSchema.safeParse({ name: ' ' }).success).toBe(false);
  expect(ingredientSchema.parse({ name: '盐' })).toEqual({ name: '盐' });
});

it('rejects a step without instructions even when it contains an image', () => {
  expect(recipeStepSchema.safeParse({ imageId: 'b0ebfe53-153c-46f4-a924-6bc3543bb885' }).success).toBe(false);
});
