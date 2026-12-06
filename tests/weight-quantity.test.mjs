import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseWeightInput, weightFromPrice } from '../src/lib/weight-quantity.ts';

test('accepts weight in kilograms or grams', () => {
  assert.equal(parseWeightInput('250 جرام', 'kg'), 0.25);
  assert.equal(parseWeightInput('0.25 كيلو', 'g'), 250);
});

test('calculates and rounds weight from price, including Arabic digits', () => {
  assert.equal(weightFromPrice('١٢٥', 500), 0.25);
  assert.equal(weightFromPrice('100', 300), 0.333);
  assert.equal(weightFromPrice('٣٧٫٥', 150), 0.25);
  assert.equal(weightFromPrice('0', 500), null);
  assert.equal(weightFromPrice('100', 0), null);
  assert.equal(weightFromPrice('abc', 500), null);
});
