import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { calculateCartPricing, finalLineTotal } from '../src/lib/cart-pricing.ts';

test('fixed customer price remains final while invoice discount applies to other lines', () => {
  const lines = [{ qty: 1, unitPrice: 100, totalPrice: 100, customerFixedPrice: true }, { qty: 1, unitPrice: 100, totalPrice: 100 }];
  assert.deepEqual(calculateCartPricing(lines, 20), { subtotal: 200, discount: 20, total: 180 });
  assert.deepEqual(lines.map(line => finalLineTotal(line, 20)), [100, 80]);
});
