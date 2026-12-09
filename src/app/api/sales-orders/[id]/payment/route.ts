import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

const immediateMethods = ['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'];

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { shiftId, expectedMethod, paymentMethod, expectedTotal, paidNowCents } = await request.json();
    if (typeof shiftId !== 'string' || !immediateMethods.includes(expectedMethod) || ![...immediateMethods, 'DEFERRED'].includes(paymentMethod) || !Number.isFinite(expectedTotal)) throw new Error('بيانات طريقة الدفع غير صالحة');
    if (paymentMethod === 'DEFERRED' && (!Number.isSafeInteger(paidNowCents) || paidNowCents < 0 || paidNowCents >= Math.round(expectedTotal * 100))) throw new Error('المبلغ المدفوع يجب أن يكون أقل من الإجمالي');
    if (expectedMethod === paymentMethod) throw new Error('اختر طريقة دفع مختلفة');
    const result = await prisma.$transaction(async tx => {
      // Serialize with closing the shift so its recorded totals cannot be stale.
      const shiftLock = await tx.shift.updateMany({ where: { id: shiftId, closedAt: null }, data: { floatCash: { increment: 0 } } });
      if (!shiftLock.count) throw new Error('الوردية مقفولة أو غير موجودة');
      const order = await tx.salesOrder.findUnique({ where: { id }, include: { shift: true, returns: { select: { id: true } } } });
      if (!order || order.status !== 'COMPLETED' || order.shiftId !== shiftId) throw new Error('التعديل متاح لفواتير الوردية المفتوحة فقط');
      if (!immediateMethods.includes(order.paymentMethod)) throw new Error('لا يمكن تعديل الآجل أو الكاش آوت من هنا');
      if (order.returns.length || order.returnedAmount) throw new Error('لا يمكن تعديل طريقة الدفع بعد تسجيل مرتجع');
      if (order.paymentMethod !== expectedMethod || Math.abs(order.total - expectedTotal) > 0.001) throw new Error('تغيرت الفاتورة؛ أعد فتحها');
      if (paymentMethod === 'DEFERRED' && !order.customerId) throw new Error('تحويل الفاتورة لآجل يتطلب أن تكون مرتبطة بعميل مسجل');
      if (paymentMethod === 'DEFERRED' && await tx.creditPayment.count({ where: { orderId: id } })) throw new Error('توجد حركات سداد لهذه الفاتورة؛ راجعها قبل التعديل');
      const changed = await tx.salesOrder.updateMany({ where: { id, shiftId, status: 'COMPLETED', returnedAmount: 0, total: order.total, paymentMethod: expectedMethod }, data: { paymentMethod } });
      if (!changed.count) throw new Error('تغيرت الفاتورة بالتزامن؛ أعد فتحها');
      if (paymentMethod === 'DEFERRED' && paidNowCents > 0) await tx.creditPayment.create({ data: { id: `conversion:${id}`, orderId: id, shiftId, amountCents: paidNowCents, paymentMethod: expectedMethod, kind: 'PAYMENT' } });
      await tx.userLog.create({ data: { userId: order.shift.userId, action: JSON.stringify({ type: 'INVOICE_PAYMENT_CORRECTION', orderId: id, previous: expectedMethod, updated: paymentMethod, total: order.total, ...(paymentMethod === 'DEFERRED' ? { paidNowCents } : {}) }) } });
      return { previous: expectedMethod, paymentMethod, total: order.total };
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'تعذر تعديل طريقة الدفع' }, { status: 400 });
  }
}
