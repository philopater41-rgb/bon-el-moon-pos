export type Material = { id: string; name: string; quantity: number; unit: string };
export type Deduction = { materialId: string; quantity: number };
export type InventoryItem = { id: string; tracksInventory?: boolean; deductions?: Deduction[]; stock?: { quantity: number; minimum: number; unit: string; recipeOnly?: boolean } | null };
export type InventoryModifier = { id: string; deductions?: Deduction[] };

export function deductOfflineInventory<T extends InventoryItem>(materials: Material[], items: T[], modifiers: InventoryModifier[], lines: Array<{ itemId: string; qty: number; modifiers: Array<{ modifierId: string }> }>) {
  const balances = new Map(materials.map(material => [material.id, { ...material }]));
  const required = new Map<string, number>();
  for (const line of lines) {
    const item = items.find(entry => entry.id === line.itemId);
    if (!item || !Array.isArray(item.deductions) || !Number.isFinite(line.qty) || line.qty <= 0) throw new Error('بيانات مخزون الصنف غير محفوظة؛ يلزم تحديث المنيو أثناء الاتصال أولاً.');
    const deductions = [...item.deductions];
    for (const selected of line.modifiers) {
      const modifier = modifiers.find(entry => entry.id === selected.modifierId);
      if (!modifier || !Array.isArray(modifier.deductions)) throw new Error('بيانات مخزون الإضافة غير محفوظة؛ يلزم تحديث المنيو أثناء الاتصال أولاً.');
      deductions.push(...modifier.deductions);
    }
    for (const deduction of deductions) {
      if (!Number.isFinite(deduction.quantity) || deduction.quantity < 0) throw new Error('مقادير المخزون غير صالحة.');
      required.set(deduction.materialId, (required.get(deduction.materialId) || 0) + deduction.quantity * line.qty);
    }
  }
  for (const [id, quantity] of required) {
    const material = balances.get(id);
    if (!material) throw new Error('بيانات الخامة غير محفوظة؛ حدّث المنيو أثناء الاتصال.');
    if (material.quantity + 1e-8 < quantity) throw new Error(`المخزون غير كافٍ: ${material.name}؛ المتاح ${material.quantity} ${material.unit}`);
    material.quantity = Math.max(0, Math.round((material.quantity - quantity) * 1e6) / 1e6);
  }
  const updatedItems = items.map(item => {
    if (!item.stock || !item.deductions?.length) return item;
    const grouped = new Map<string, number>();
    for (const deduction of item.deductions) grouped.set(deduction.materialId, (grouped.get(deduction.materialId) || 0) + deduction.quantity);
    const limits = [...grouped].filter(([, quantity]) => quantity > 0).map(([id, quantity]) => (balances.get(id)?.quantity ?? 0) / quantity);
    if (!limits.length) return item;
    const possible = Math.min(...limits);
    const quantity = item.stock.unit === 'unit' ? Math.floor(possible + 1e-10) : Math.floor((possible + 1e-10) * 1000) / 1000;
    return { ...item, stock: { ...item.stock, quantity } };
  });
  return { materials: [...balances.values()], items: updatedItems };
}
