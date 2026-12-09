import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { netOrderCost } from '../src/lib/net-order-cost.ts';

test('يطرح تكلفة المرتجع الذي عاد للمخزون في المرتجع الجزئي والكامل', () => {
  const lines = [{ itemId: 'a', qty: 1, unitCost: 100 }, { itemId: 'b', qty: 2, unitCost: 50 }];
  assert.equal(netOrderCost(lines, [{ restockItems: true, items: [{ itemId: 'b', quantity: 1 }] }]), 150);
  assert.equal(netOrderCost(lines, [{ restockItems: true, items: [{ itemId: 'a', quantity: 1 }, { itemId: 'b', quantity: 2 }] }]), 0);
  assert.equal(netOrderCost(lines, [{ restockItems: false, items: [{ itemId: 'a', quantity: 1 }] }]), 200);
});

test('لا يخصم المرتجع مرتين لو الصنف مكرر في الفاتورة', () => {
  const lines = [{ itemId: 'a', qty: 1, unitCost: 10 }, { itemId: 'a', qty: 2, unitCost: 10 }];
  assert.equal(netOrderCost(lines, [{ restockItems: true, items: [{ itemId: 'a', quantity: 1.5 }] }]), 15);
});
