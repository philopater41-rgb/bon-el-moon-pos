import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { itemStockMarker } from '@/lib/item-stock';
import { findLegacyWeight } from '@/lib/legacy-weight';

// Replace one complete invoice line in its still-open shift. Historical returns
// are deliberately excluded: they must retain their original prices and stock.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { lineId, oldItemId, replacementId, shiftId, expectedTotal, expectedReplacementPrice, expectedCustomerPrice } = await request.json();
    if (![lineId, oldItemId, replacementId, shiftId].every(value => typeof value === 'string' && value) || !Number.isFinite(expectedTotal) || !Number.isFinite(expectedReplacementPrice)) throw new Error('بيانات تصحيح الفاتورة غير مكتملة');
    if (oldItemId === replacementId) throw new Error('اختر صنفاً مختلفاً');
    const result = await prisma.$transaction(async tx => {
      let order = await tx.salesOrder.findUnique({ where: { id }, include: { shift: true, returns: true, items: { include: { modifiers: true } } } });
      if (order?.paymentMethod === 'DEFERRED') {
        await tx.salesOrder.updateMany({ where: { id, paymentMethod: 'DEFERRED' }, data: { paymentMethod: 'DEFERRED' } });
        order = await tx.salesOrder.findUniqueOrThrow({ where: { id }, include: { shift: true, returns: true, items: { include: { modifiers: true } } } });
      }
      if (!order || order.status !== 'COMPLETED' || order.paymentMethod === 'CASH_OUT') throw new Error('لا يمكن تعديل هذه الفاتورة');
      if (order.shiftId !== shiftId || order.shift.closedAt) throw new Error('يمكن التصحيح فقط في وردية الفاتورة المفتوحة');
      if (order.returns.length || order.returnedAmount) throw new Error('لا يمكن تعديل فاتورة عليها مرتجعات');
      if (Math.abs(order.total - expectedTotal) > 0.001) throw new Error('تغيرت الفاتورة؛ أعد فتحها');
      const line = order.items.find(item => item.id === lineId && item.itemId === oldItemId);
      if (!line) throw new Error('تغير الصنف؛ أعد فتح الفاتورة');
      const replacement = await tx.item.findUnique({ where: { id: replacementId }, include: { recipe: { include: { rawMaterial: true } } } });
      if (!replacement?.isActive) throw new Error('الصنف البديل غير متاح');
      if (!Number.isFinite(replacement.price) || replacement.price < 0) throw new Error('سعر الصنف البديل غير صالح');
      if (Math.abs(replacement.price - expectedReplacementPrice) > 1e-6) throw new Error('سعر الصنف البديل تغير؛ حدّث القائمة وحاول مجدداً');
      const customerPrice = order.customerId ? await tx.customerItemPrice.findUnique({ where: { customerId_itemId: { customerId: order.customerId, itemId: replacement.id } } }) : null;
      if ((customerPrice?.price ?? null) !== (expectedCustomerPrice ?? null)) throw new Error('سعر العميل تغير؛ حدّث القائمة وحاول مجدداً');
      if (line.invoiceDiscountRate === null && customerPrice) throw new Error('هذه فاتورة قديمة؛ استخدم المرتجع وسجّل الصنف بسعر العميل في فاتورة جديدة');
      const replacementUnitPrice = customerPrice?.price ?? replacement.price;
      const legacyNew = replacement.recipe.length ? null : await findLegacyWeight(tx, replacement.id);
      const tracked = replacement.recipe.find(recipe => recipe.rawMaterial.name.endsWith(itemStockMarker(replacement.id)));
      const oldIngredients = await tx.recipe.findMany({ where: { itemId: oldItemId }, include: { rawMaterial: true } });
      const legacyOld = oldIngredients.length ? null : await findLegacyWeight(tx, oldItemId, true);
      const oldTracked = oldIngredients.find(recipe => recipe.rawMaterial.name.endsWith(itemStockMarker(oldItemId)));
      const oldUnit = legacyOld ? 'kg' : oldTracked && ['kg', 'g'].includes(oldTracked.rawMaterial.deductUnit) ? oldTracked.rawMaterial.deductUnit : 'unit';
      const newUnit = legacyNew ? 'kg' : tracked && ['kg', 'g'].includes(tracked.rawMaterial.deductUnit) ? tracked.rawMaterial.deductUnit : 'unit';
      if (oldUnit !== newUnit) throw new Error('وحدة الصنف البديل مختلفة؛ استخدم المرتجع وسجل بيعاً جديداً');
      const weighted = Boolean(legacyNew || (tracked && ['kg', 'g'].includes(tracked.rawMaterial.deductUnit)));
      if ((!weighted && !Number.isInteger(line.qty)) || (weighted && Math.abs(line.qty * 1000 - Math.round(line.qty * 1000)) > 1e-7)) throw new Error('كمية السطر لا تناسب وحدة الصنف البديل');
      const originalGross = line.qty * line.unitPrice;
      if (originalGross <= 0 || line.totalPrice < 0 || line.totalPrice > originalGross + 1e-6) throw new Error('لا يمكن تحديد خصم السطر الأصلي');
      const previousLineSum = order.items.reduce((sum, item) => sum + item.totalPrice, 0);
      if (previousLineSum <= 0 || order.total < 0 || order.total > previousLineSum + 0.01) throw new Error('لا يمكن تحديد خصم الفاتورة الأصلي');
      const lineNet = line.invoiceDiscountRate === null
        ? replacementUnitPrice * line.qty * (line.totalPrice / originalGross)
        : replacementUnitPrice * line.qty * (customerPrice ? 1 : (1 - line.itemDiscountRate / 100) * (1 - line.invoiceDiscountRate / 100));
      const subtotal = Math.round((order.subtotal - originalGross + replacementUnitPrice * line.qty) * 100) / 100;
      const total = line.invoiceDiscountRate === null
        ? Math.round((previousLineSum - line.totalPrice + lineNet) * order.total / previousLineSum * 100) / 100
        : Math.round((order.total - line.totalPrice + lineNet) * 100) / 100;
      if (order.paymentMethod === 'DEFERRED') {
        const payments = await tx.creditPayment.findMany({ where: { orderId: id }, select: { amountCents: true } });
        if (payments.reduce((sum, payment) => sum + payment.amountCents, 0) > Math.round(total * 100)) throw new Error('التصحيح سيجعل المدفوع أكبر من الإجمالي؛ سجّل مرتجعًا للفرق أولًا');
      }
      const discount = Math.round((subtotal - total) * 100) / 100;
      if (subtotal < 0 || total < 0 || discount < -0.001) throw new Error('قيمة الفاتورة بعد التصحيح غير صالحة');
      if (!Array.isArray(line.stockSnapshot)) throw new Error('الفاتورة قديمة ولا يوجد سجل دقيق للمخزون؛ استخدم المرتجع بدون إعادة للمخزون وراجعه يدوياً');
      const newRecipeOnly = replacement.stockMode !== 'PREPARED' && replacement.recipe.some(ingredient => !ingredient.rawMaterial.name.endsWith(itemStockMarker(replacement.id)) && ingredient.quantity > 0);
      if (replacement.stockMode === 'PREPARED' && !tracked) throw new Error('رصيد الصنف المحضر غير متاح');
      const newSnapshot = replacement.recipe.filter(ingredient => replacement.stockMode === 'PREPARED' ? ingredient.rawMaterial.name.endsWith(itemStockMarker(replacement.id)) : (!newRecipeOnly || !ingredient.rawMaterial.name.endsWith(itemStockMarker(replacement.id)))).map(ingredient => ({ materialId: ingredient.rawMaterialId, quantity: ingredient.quantity * line.qty }));
      if (legacyNew) newSnapshot.push({ materialId: legacyNew.id, quantity: line.qty * 1000 });
      const updatedLine = await tx.salesOrderItem.updateMany({ where: { id: line.id, itemId: line.itemId, qty: line.qty, unitPrice: line.unitPrice, totalPrice: line.totalPrice }, data: { itemId: replacement.id, unitPrice: replacementUnitPrice, totalPrice: lineNet, comment: null, customerPriceFixed: Boolean(customerPrice), itemDiscountRate: customerPrice ? 0 : line.itemDiscountRate, recipeOnlyAtSale: newRecipeOnly, stockSnapshot: newSnapshot } });
      if (!updatedLine.count) throw new Error('تغير الصنف بالتزامن؛ أعد المحاولة');
      const claimed = await tx.salesOrder.updateMany({ where: { id, total: order.total, subtotal: order.subtotal, discount: order.discount, returnedAmount: 0, status: 'COMPLETED', paymentMethod: order.paymentMethod }, data: { subtotal, discount, total } });
      if (!claimed.count) throw new Error('تغيرت الفاتورة بالتزامن؛ أعد فتحها');
      const changes = new Map<string, number>();
      const add = (materialId: string, delta: number) => changes.set(materialId, (changes.get(materialId) || 0) + delta);
      for (const value of line.stockSnapshot) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.materialId !== 'string' || typeof value.quantity !== 'number' || !Number.isFinite(value.quantity) || value.quantity < 0) throw new Error('سجل المخزون غير صالح');
        add(value.materialId, value.quantity);
      }
      for (const value of newSnapshot) add(value.materialId, -value.quantity);
      for (const [materialId, delta] of [...changes].sort(([a], [b]) => a.localeCompare(b))) {
        if (delta >= 0) await tx.rawMaterial.update({ where: { id: materialId }, data: { stockQty: { increment: delta } } });
        else {
          const changed = await tx.rawMaterial.updateMany({ where: { id: materialId, stockQty: { gte: -delta } }, data: { stockQty: { increment: delta } } });
          if (!changed.count) throw new Error('مخزون الصنف البديل أو خاماته غير كافٍ');
        }
      }
      await tx.salesOrderItemModifier.deleteMany({ where: { orderItemId: line.id } });
      await tx.userLog.create({ data: { userId: order.shift.userId, action: JSON.stringify({ type: 'INVOICE_LINE_CORRECTION', orderId: id, lineBefore: line, replacementId, previous: { subtotal: order.subtotal, discount: order.discount, total: order.total }, updated: { subtotal, discount, total }, delta: total - order.total }) } });
      return { oldTotal: order.total, total, delta: Math.round((total - order.total) * 100) / 100, paymentMethod: order.paymentMethod };
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'تعذر تصحيح الفاتورة' }, { status: 400 });
  }
}
