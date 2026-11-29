import { z } from 'zod';

const entryText = z.string().trim().min(1);

export const ingredientSchema = z.object({
  name: entryText,
  quantity: entryText.optional(),
  unit: entryText.optional(),
});

export const recipeStepSchema = z.object({
  text: entryText,
  imageId: z.uuid().optional(),
});

export type Ingredient = z.infer<typeof ingredientSchema>;
export type RecipeStep = z.infer<typeof recipeStepSchema>;
