import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { itemStockMarker } from '@/lib/item-stock';
import { preparationPlan, PreparationShortageError } from '@/lib/preparation-plan';

export async function POST(request: Request) {
  try {
    const { id, itemId, quantity } = await request.json();
    if (typeof id !== 'string' || id.length < 16 || id.length > 80 || typeof itemId !== 'string') throw new Error('بيانات التحضير غير صالحة');
    const amount = Number(quantity);
    const result = await prisma.$transaction(async tx => {
      const previous = await tx.preparation.findUnique({ where: { id } });
      if (previous) {
        if (previous.itemId !== itemId || previous.quantity !== amount) throw new Error('رقم عملية التحضير مستخدم لبيانات مختلفة');
        return previous;
      }
      const item = await tx.item.findUnique({ where: { id: itemId }, include: { recipe: { include: { rawMaterial: true } } } });
      if (!item || !item.isActive || item.stockMode !== 'PREPARED') throw new Error('اختر صنفاً مضبوطاً على رصيد محضّر');
      const marker = item.recipe.find(r => r.rawMaterial.name.endsWith(itemStockMarker(itemId)));
      if (!marker || marker.quantity !== 1) throw new Error('رصيد الصنف المحضّر غير متاح');
      if (marker.rawMaterial.deductUnit === 'unit' && !Number.isInteger(amount)) throw new Error('كمية التحضير بالقطعة يجب أن تكون عدداً صحيحاً');
      const ingredients = item.recipe.filter(r => r.rawMaterialId !== marker.rawMaterialId);
      const movements = preparationPlan(amount, ingredients.map(r => ({ materialId: r.rawMaterialId, perUnit: r.quantity, available: r.rawMaterial.stockQty, name: r.rawMaterial.name, unit: r.rawMaterial.deductUnit })));
      const record = await tx.preparation.create({ data: { id, itemId, quantity: amount, movements } });
      for (const movement of movements.sort((a, b) => a.materialId.localeCompare(b.materialId))) {
        const updated = await tx.rawMaterial.updateMany({ where: { id: movement.materialId, isActive: true, stockQty: { gte: movement.quantity } }, data: { stockQty: { decrement: movement.quantity } } });
        if (!updated.count) throw new Error('المخزون غير كافٍ للتحضير أو تغير بالتزامن');
      }
      await tx.rawMaterial.update({ where: { id: marker.rawMaterialId }, data: { stockQty: { increment: amount } } });
      return record;
    });
    return NextResponse.json({ preparation: result });
  } catch (error) {
    console.error('Preparation error', error);
    if (error instanceof PreparationShortageError) return NextResponse.json({ error: error.message, shortages: error.shortages }, { status: 400 });
    if (typeof error === 'object' && error !== null && 'code' in error) {
      return NextResponse.json({ error: 'تعذر تأكيد التحضير؛ أعد المحاولة بنفس العملية' }, { status: 503 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : 'تعذر تسجيل التحضير' }, { status: 400 });
  }
}
