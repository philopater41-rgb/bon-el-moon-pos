/** Restocked returned units are no longer cost of goods sold. */
export function netOrderCost(
  lines: Array<{ itemId: string; qty: number; unitCost: number }>,
  returns: Array<{ restockItems: boolean; items: Array<{ itemId: string; quantity: number }> }>,
): number {
  const returned = new Map<string, number>();
  for (const entry of returns) {
    if (!entry.restockItems) continue;
    for (const item of entry.items) {
      if (Number.isFinite(item.quantity) && item.quantity > 0) returned.set(item.itemId, (returned.get(item.itemId) || 0) + item.quantity);
    }
  }
  let cost = 0;
  for (const line of lines) {
    const quantity = Math.max(0, line.qty);
    const restored = Math.min(quantity, returned.get(line.itemId) || 0);
    returned.set(line.itemId, (returned.get(line.itemId) || 0) - restored);
    cost += (quantity - restored) * line.unitCost;
  }
  return cost;
}
