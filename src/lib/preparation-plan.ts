/** Calculate the stock movements for a single preparation, in each material's deduction unit. */
export function preparationPlan(
  quantity: number,
  ingredients: Array<{ materialId: string; perUnit: number; available: number; name?: string; unit?: string }>,
) {
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('كمية التحضير غير صالحة');
  const grouped = new Map<string, { quantity: number; available: number; name?: string; unit?: string }>();
  for (const ingredient of ingredients) {
    if (!ingredient.materialId || !Number.isFinite(ingredient.perUnit) || ingredient.perUnit <= 0 || !Number.isFinite(ingredient.available) || ingredient.available < 0) {
      throw new Error('مقادير الوصفة أو رصيد الخامة غير صالح');
    }
    const previous = grouped.get(ingredient.materialId);
    if (previous && previous.available !== ingredient.available) throw new Error('رصيد الخامة غير متطابق');
    grouped.set(ingredient.materialId, { quantity: (previous?.quantity || 0) + ingredient.perUnit * quantity, available: ingredient.available, name: ingredient.name, unit: ingredient.unit });
  }
  if (!grouped.size) throw new Error('أضف مقادير الوصفة قبل التحضير');
  return [...grouped].map(([materialId, value]) => {
    if (value.quantity > value.available + 1e-9) {
      const number = (n: number) => Number(n.toFixed(3));
      const unit = ({ kg: 'كجم', g: 'جرام', unit: 'قطعة', ml: 'مل' } as Record<string, string>)[value.unit || ''] || value.unit || '';
      throw new Error(value.name ? `المخزون غير كافٍ للتحضير: ${value.name} — المطلوب ${number(value.quantity)} ${unit}، المتاح ${number(value.available)} ${unit}` : 'المخزون غير كافٍ للتحضير');
    }
    return { materialId, quantity: value.quantity };
  });
}
