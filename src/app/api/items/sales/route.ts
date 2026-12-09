import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { returnedByLine } from '@/lib/return-lines';
import { itemStockMarker } from '@/lib/item-stock';

export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'الصنف مطلوب' }, { status: 400 });
    const lines = await prisma.salesOrderItem.findMany({ where: { itemId: id, order: { status: { in: ['COMPLETED', 'REFUNDED'] } } }, orderBy: { order: { createdAt: 'desc' } }, include: { item: { include: { category: true, recipe: { include: { rawMaterial: true } } } }, order: { include: { items: true, returns: { include: { items: true } } } }, modifiers: { include: { modifier: { select: { name: true } } } } } });
    const result = lines.map(line => {
      let returnedQty: number | null = 0;
      try { returnedQty = returnedByLine(line.order.items, line.order.returns.flatMap(ret => ret.items)).get(line.id) || 0; } catch { returnedQty = null; }
      const ingredients = line.item.recipe.filter(r => !r.rawMaterial.name.endsWith(itemStockMarker(id)));
      const recipeCost = ingredients.reduce((sum,r) => sum + r.quantity * (r.rawMaterial.conversionFactor > 0 ? r.rawMaterial.costPerPurchaseUnit / r.rawMaterial.conversionFactor : 0), 0);
      const unitCost = (recipeCost > 0 ? recipeCost : line.item.cost) + line.item.operatingCost;
      const netQty = returnedQty === null ? null : Math.max(0, line.qty - returnedQty);
      const sumLines = line.order.items.reduce((sum,item) => sum + item.totalPrice, 0);
      const revenue = netQty === null ? null : (sumLines > 0 ? line.totalPrice * netQty / line.qty * line.order.total / sumLines : 0);
      const cost = netQty === null ? null : unitCost * netQty;
      const profit = revenue === null || cost === null ? null : revenue - cost;
      return { id: line.id, itemName: line.item.name, categoryName: line.item.category.name, qty: line.qty, unitPrice: line.unitPrice, returnedQty, cost, profit, markup: cost && profit !== null ? profit / cost * 100 : null, order: { createdAt: line.order.createdAt, customerName: line.order.customerName, receiptNumber: line.order.receiptNumber } };
    });
    return NextResponse.json({ lines: result });
  } catch (error) { console.error('Item sales error:', error); return NextResponse.json({ error: 'تعذر تحميل مبيعات الصنف' }, { status: 500 }); }
}
