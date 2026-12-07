import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { recipeAvailability } from '../src/lib/recipe-availability.ts';

test('calculates the limiting ingredient and combines duplicate ingredients', () => {
  const ingredients = [
    { rawMaterialId: 'coffee', quantity: 0.8, rawMaterial: { stockQty: 2 } },
    { rawMaterialId: 'spice', quantity: 100, rawMaterial: { stockQty: 300 } },
    { rawMaterialId: 'spice', quantity: 100, rawMaterial: { stockQty: 300 } },
  ];
  assert.equal(recipeAvailability(ingredients, 'kg'), 1.5);
  assert.equal(recipeAvailability(ingredients, 'unit'), 1);
  assert.equal(recipeAvailability([], 'kg'), 0);
});
