export function recipeAvailability(ingredients: Array<{ rawMaterialId: string; quantity: number; rawMaterial: { stockQty: number } }>, unit: string): number {
  const grouped = new Map<string, { quantity: number; stock: number }>();
  for (const ingredient of ingredients) {
    if (ingredient.quantity <= 0) continue;
    const current = grouped.get(ingredient.rawMaterialId);
    grouped.set(ingredient.rawMaterialId, { quantity: (current?.quantity || 0) + ingredient.quantity, stock: Math.max(0, ingredient.rawMaterial.stockQty) });
  }
  if (!grouped.size) return 0;
  const possible = Math.min(...[...grouped.values()].map(item => item.stock / item.quantity));
  return unit === 'unit' ? Math.floor(possible) : Math.floor((possible + 1e-10) * 1000) / 1000;
}
