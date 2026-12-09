import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { preparationPlan } from '../src/lib/preparation-plan.ts';

test('تحضير 2 كجم يستهلك مقادير الكيلوجرام مرتين، بما فيها الخامات المتكررة', () => {
  assert.deepEqual(preparationPlan(2, [
    { materialId: 'coffee', perUnit: 450, available: 1000 },
    { materialId: 'spice', perUnit: 10, available: 50 },
    { materialId: 'spice', perUnit: 5, available: 50 },
  ]), [{ materialId: 'coffee', quantity: 900 }, { materialId: 'spice', quantity: 30 }]);
});

test('يرفض التحضير عند عدم كفاية إجمالي خامة مكررة أو وجود كمية غير صالحة', () => {
  assert.throws(() => preparationPlan(2, [
    { materialId: 'coffee', perUnit: 300, available: 1000 },
    { materialId: 'coffee', perUnit: 250, available: 1000 },
  ]), /غير كاف/);
  assert.throws(() => preparationPlan(-1, []), /غير صالحة/);
  assert.throws(() => preparationPlan(1, []), /مقادير/);
});

test('يوضح الخامة الناقصة والمطلوب والمتاح للتحضير', () => {
  assert.throws(() => preparationPlan(10, [
    { materialId: 'coffee', name: 'حبشي فاتح', unit: 'g', perUnit: 37.5, available: 19.0625 },
  ]), /حبشي فاتح.*المطلوب 375 جرام.*المتاح 19\.063 جرام/);
});

test('يرجع كل الخامات الناقصة مجمعة بوحداتها', () => {
  assert.throws(() => preparationPlan(2, [
    { materialId: 'a', name: 'بن', unit: 'g', perUnit: 20, available: 10 },
    { materialId: 'a', name: 'بن', unit: 'g', perUnit: 5, available: 10 },
    { materialId: 'b', name: 'لبن', unit: 'ml', perUnit: 100, available: 50 },
  ]), error => {
    assert.deepEqual(error.shortages.map(s => [s.name, s.needed, s.available, s.unit]), [
      ['بن', 50, 10, 'g'], ['لبن', 200, 50, 'ml'],
    ]);
    return true;
  });
});
