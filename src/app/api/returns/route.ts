import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { itemStockMarker } from '@/lib/item-stock';
import { findLegacyWeight } from '@/lib/legacy-weight';
import { returnedByLine } from '@/lib/return-lines';
import { randomUUID } from 'crypto';

// GET: Fetch all order returns
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const orderId = searchParams.get('orderId');
    const shiftId = searchParams.get('shiftId');

    const where: Prisma.OrderReturnWhereInput = {};
    if (orderId) where.orderId = orderId;
    if (shiftId) where.shiftId = shiftId;

    const returns = await prisma.orderReturn.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        order: {
          include: {
            shift: { select: { id: true, cashierName: true, openedAt: true, user: { select: { name: true } } } },
            table: { select: { name: true } },
            customer: { select: { name: true, phone: true } },
            items: {
              include: {
                item: { select: { id: true, name: true, price: true } },
                modifiers: { include: { modifier: { select: { name: true } } } },
              },
            },
          },
        },
        items: {
          include: {
            item: { select: { id: true, name: true } },
          },
        },
      },
    });

    return NextResponse.json({ returns });
  } catch (error) {
    console.error('GET returns error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// POST: Process an order return / refund
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const {
      orderId,
      shiftId,
      refundAmount,
      paymentMethod = 'CASH',
      reason,
      cashierName,
      restockItems = true,
      items, // Array<{ itemId: string; quantity: number; refundPrice: number }>
    } = body;

    if (!orderId || !refundAmount || Number(refundAmount) <= 0) {
      return NextResponse.json({ error: 'بيانات المرتجع غير مكتملة' }, { status: 400 });
    }

    if (!reason || !reason.trim()) {
      return NextResponse.json({ error: 'سبب الإرجاع مطلوب' }, { status: 400 });
    }

    const totalRefundVal = Number(refundAmount);
    if (!Number.isFinite(totalRefundVal) || !['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'].includes(paymentMethod)) {
      return NextResponse.json({ error: 'مبلغ المرتجع أو طريقة الدفع غير صالحة' }, { status: 400 });
    }
    if (items !== undefined && !Array.isArray(items)) {
      return NextResponse.json({ error: 'أصناف المرتجع غير صالحة' }, { status: 400 });
    }

    const result = await prisma.$transaction(async (tx) => {
      let order = await tx.salesOrder.findUnique({
        where: { id: orderId },
        include: { items: { include: { modifiers: true } }, returns: { include: { items: true } } },
      });
      if (!order) throw new Error('الطلب غير موجود');
      if (order.paymentMethod === 'DEFERRED') {
        await tx.salesOrder.updateMany({ where: { id: orderId, paymentMethod: 'DEFERRED' }, data: { paymentMethod: 'DEFERRED' } });
        order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: { include: { modifiers: true } }, returns: { include: { items: true } } } });
      }
      if (!['COMPLETED', 'REFUNDED'].includes(order.status)) throw new Error('لا يمكن إرجاع هذا الطلب');
      if (order.paymentMethod === 'CASH_OUT') throw new Error('لا يمكن إرجاع عملية كاش آوت تلقائياً؛ يلزم تسويتها يدوياً');
      const newReturnedAmount = (order.returnedAmount || 0) + totalRefundVal;
      if (newReturnedAmount > order.total + 0.000001) throw new Error('مبلغ المرتجع يتجاوز المبلغ المتبقي من الفاتورة');
      const returnShiftId = shiftId || order.shiftId;
      const returnShift = await tx.shift.findUnique({ where: { id: returnShiftId } });
      if (!returnShift || returnShift.closedAt) throw new Error('يجب تسجيل المرتجع في وردية مفتوحة');
      const requested = new Map<string, number>();
      const previous = returnedByLine(order.items, order.returns.flatMap(ret => ret.items));
      for (const it of items || []) {
        const qty = Number(it.quantity);
        if (!it.itemId || !Number.isFinite(qty) || qty <= 0 || Math.abs(qty * 1000 - Math.round(qty * 1000)) > 1e-7 || !Number.isFinite(Number(it.refundPrice)) || Number(it.refundPrice) < 0) throw new Error('بيانات صنف المرتجع غير صالحة');
        const candidates = order.items.filter(line => line.itemId === it.itemId);
        const line = it.lineId ? candidates.find(candidate => candidate.id === it.lineId) : candidates.length === 1 ? candidates[0] : undefined;
        if (!line || line.id.includes(':')) throw new Error('حدد سطر الصنف المطلوب إرجاعه');
        const tracked = await tx.recipe.findFirst({ where: { itemId: it.itemId, rawMaterial: { name: { endsWith: itemStockMarker(it.itemId) } } }, include: { rawMaterial: true } });
        if ((!tracked || !['kg', 'g'].includes(tracked.rawMaterial.deductUnit)) && !(await findLegacyWeight(tx, it.itemId, true)) && !Number.isInteger(qty)) throw new Error('كمية القطع المرتجعة يجب أن تكون عددًا صحيحًا');
        requested.set(line.id, (requested.get(line.id) || 0) + qty);
      }
      for (const [lineId, qty] of requested) {
        const line = order.items.find(item => item.id === lineId)!;
        if (qty > line.qty - (previous.get(lineId) || 0) + 1e-8) throw new Error('كمية المرتجع تتجاوز الكمية المباعة المتبقية');
      }
      const lineTotal = order.items.reduce((sum, line) => sum + line.totalPrice, 0);
      if (!requested.size || lineTotal <= 0) throw new Error('حدد أصناف المرتجع أولاً');
      const refundGross = [...requested].reduce((sum, [lineId, qty]) => {
        const line = order.items.find(item => item.id === lineId)!;
        return sum + line.totalPrice * qty / line.qty;
      }, 0);
      const allReturned = order.items.every(line => {
        return Math.abs((previous.get(line.id) || 0) + (requested.get(line.id) || 0) - line.qty) < 1e-7;
      });
      const remainingRefund = order.total - (order.returnedAmount || 0);
      const expectedRefund = allReturned ? remainingRefund : Math.min(remainingRefund, Math.round(refundGross / lineTotal * order.total * 100) / 100);
      if (Math.abs(expectedRefund - totalRefundVal) > 0.001) throw new Error('قيمة المرتجع لا تطابق الأصناف المحددة');
      const isFullReturn = newReturnedAmount >= order.total - 0.000001;
      const claimed = await tx.salesOrder.updateMany({ where: { id: orderId, returnedAmount: order.returnedAmount, total: order.total, status: order.status }, data: {
        returnStatus: isFullReturn ? 'FULL' : 'PARTIAL', returnedAmount: newReturnedAmount,
        returnReason: reason.trim(), status: isFullReturn ? 'REFUNDED' : order.status,
      } });
      if (!claimed.count) throw new Error('تم تعديل الفاتورة بالتزامن؛ أعد فتحها وحاول مرة أخرى');
      const orderReturn = await tx.orderReturn.create({
        data: {
          orderId, receiptNumber: order.receiptNumber, shiftId: returnShiftId,
          refundAmount: totalRefundVal, paymentMethod: order.paymentMethod === 'DEFERRED' ? 'DEFERRED' : paymentMethod, reason: reason.trim(), cashierName: cashierName || null,
          restockItems: Boolean(restockItems),
          items: { create: [...requested].map(([lineId, quantity]) => { const line = order.items.find(item => item.id === lineId)!; return { id: `line1:${lineId}:${randomUUID()}`, itemId: line.itemId, quantity, refundPrice: Math.round(line.totalPrice * quantity / line.qty / lineTotal * order.total * 100) / 100 }; }) },
        }, include: { items: true },
      });
      let cashRefundCents = 0;
      if (order.paymentMethod === 'DEFERRED') {
        const payments = await tx.creditPayment.findMany({ where: { orderId }, select: { amountCents: true } });
        const paid = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
        const remainingPrice = Math.round((order.total - newReturnedAmount) * 100);
        cashRefundCents = Math.max(0, paid - remainingPrice);
        if (cashRefundCents) await tx.creditPayment.create({ data: { orderId, shiftId: returnShiftId, amountCents: -cashRefundCents, paymentMethod, kind: 'RETURN_REFUND' } });
      }
      if (restockItems) {
        for (const [lineId, qty] of requested) {
          const line = order.items.find(item => item.id === lineId)!;
          const itemId = line.itemId;
          const ingredients = await tx.recipe.findMany({ where: { itemId }, include: { rawMaterial: true } });
          for (const ing of ingredients) if (!line.recipeOnlyAtSale || !ing.rawMaterial.name.endsWith(itemStockMarker(itemId))) await tx.rawMaterial.update({ where: { id: ing.rawMaterialId }, data: { stockQty: { increment: ing.quantity * qty } } });
          const legacy = await findLegacyWeight(tx, itemId, true);
          if (legacy) await tx.rawMaterial.update({ where: { id: legacy.id }, data: { stockQty: { increment: qty * 1000 } } });
          for (const modifier of line.modifiers) {
            const ingredients = await tx.recipeModifier.findMany({ where: { modifierId: modifier.modifierId } });
            for (const ing of ingredients) await tx.rawMaterial.update({ where: { id: ing.rawMaterialId }, data: { stockQty: { increment: ing.quantity * qty } } });
          }
        }
      }
      return { ...orderReturn, cashRefundCents };
    });
    return NextResponse.json({ success: true, returnRecord: result });
  } catch (caught: unknown) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
    console.error('POST order return error:', error);
    return NextResponse.json({ error: error.message || 'Failed to process return' }, { status: 400 });
  }
}
