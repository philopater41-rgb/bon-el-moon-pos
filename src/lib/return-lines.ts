// Return item IDs are text in the existing database. A versioned prefix links
// new returns to an invoice line without changing old operating records.
export function returnLineId(returnItemId: string): string | null {
  const match = /^line1:([^:]+):/.exec(returnItemId);
  return match ? match[1] : null;
}

export function returnedByLine(
  lines: Array<{ id: string; itemId: string }>,
  previous: Array<{ id: string; itemId: string; quantity: number }>,
): Map<string, number> {
  const result = new Map<string, number>();
  for (const returned of previous) {
    const recorded = returnLineId(returned.id);
    const candidates = lines.filter(line => line.itemId === returned.itemId);
    const line = recorded ? candidates.find(candidate => candidate.id === recorded) : candidates.length === 1 ? candidates[0] : undefined;
    if (!line) throw new Error('يوجد مرتجع قديم لا يحدد السطر الأصلي للصنف المكرر؛ يلزم مراجعته قبل إرجاع هذا الصنف');
    result.set(line.id, (result.get(line.id) || 0) + returned.quantity);
  }
  return result;
}
