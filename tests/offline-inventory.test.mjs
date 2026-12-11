import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { deductOfflineInventory } from '../src/lib/offline-inventory.ts';

test('offline sales deduct shared stock and modifiers without overselling', () => {
  const materials = [{ id: 'coffee', name: 'coffee', quantity: 2, unit: 'kg' }, { id: 'milk', name: 'milk', quantity: 1, unit: 'unit' }];
  const items = [{ id: 'plain', deductions: [{ materialId: 'coffee', quantity: 1 }], stock: { quantity: 2, minimum: 0, unit: 'kg' } }, { id: 'blend', deductions: [{ materialId: 'coffee', quantity: 0.5 }], stock: { quantity: 4, minimum: 0, unit: 'kg', recipeOnly: true } }];
  const modifiers = [{ id: 'extra', deductions: [{ materialId: 'milk', quantity: 1 }] }];
  const result = deductOfflineInventory(materials, items, modifiers, [{ itemId: 'plain', qty: 1, modifiers: [{ modifierId: 'extra' }] }]);
  assert.equal(result.materials.find(m => m.id === 'coffee').quantity, 1);
  assert.equal(result.items.find(i => i.id === 'blend').stock.quantity, 2);
  assert.throws(() => deductOfflineInventory(result.materials, result.items, modifiers, [{ itemId: 'plain', qty: 1.5, modifiers: [] }]), /غير كاف/);
  assert.throws(() => deductOfflineInventory(result.materials, result.items, modifiers, [{ itemId: 'plain', qty: 0.1, modifiers: [{ modifierId: 'extra' }] }]), /غير كاف/);
  assert.equal(materials[0].quantity, 2);
});

test('offline checkout refuses incomplete cached recipe data', () => {
  assert.throws(() => deductOfflineInventory([], [{ id: 'old', tracksInventory: true }], [], [{ itemId: 'old', qty: 1, modifiers: [] }]), /غير محفوظة/);
});
