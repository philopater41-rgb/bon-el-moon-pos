import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

const immediateMethods = ['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'];

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { shiftId, expectedMethod, paymentMethod, expectedTotal } = await request.json();
    if (typeof shiftId !== 'string' || !immediateMethods.includes(expectedMethod) || !immediateMethods.includes(paymentMethod) || !Number.isFinite(expectedTotal)) throw new Error('بيانات طريقة الدفع غير صالحة');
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
      const changed = await tx.salesOrder.updateMany({ where: { id, shiftId, status: 'COMPLETED', returnedAmount: 0, total: order.total, paymentMethod: expectedMethod }, data: { paymentMethod } });
      if (!changed.count) throw new Error('تغيرت الفاتورة بالتزامن؛ أعد فتحها');
      await tx.userLog.create({ data: { userId: order.shift.userId, action: JSON.stringify({ type: 'INVOICE_PAYMENT_CORRECTION', orderId: id, previous: expectedMethod, updated: paymentMethod, total: order.total }) } });
      return { previous: expectedMethod, paymentMethod, total: order.total };
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'تعذر تعديل طريقة الدفع' }, { status: 400 });
  }
}
