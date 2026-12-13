import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { cairoDayStart, nextCalendarDay } from '@/lib/cairo-date';

class CreditValidationError extends Error {}
const methods = ['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'];
const cents = (value: number) => Math.round(value * 100);

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    if (params.get('payments') === '1') {
      const date = params.get('date') || '';
      let start: Date, end: Date;
      try { start = cairoDayStart(date); end = cairoDayStart(nextCalendarDay(date)); }
      catch { return NextResponse.json({ error: 'تاريخ السداد غير صالح' }, { status: 400 }); }
      const payments = await prisma.creditPayment.findMany({ where: { createdAt: { gte: start, lt: end } }, orderBy: { createdAt: 'desc' }, include: { order: { select: { id: true, receiptNumber: true, customerName: true, total: true, returnedAmount: true, createdAt: true, customer: { select: { name: true } }, creditPayments: { select: { amountCents: true } } } } } });
      return NextResponse.json({ payments: payments.map(payment => ({ id: payment.id, createdAt: payment.createdAt, kind: payment.kind, amountCents: payment.amountCents, paymentMethod: payment.paymentMethod, order: { id: payment.order.id, receiptNumber: payment.order.receiptNumber, customerName: payment.order.customer?.name || payment.order.customerName, total: payment.order.total, createdAt: payment.order.createdAt, outstandingCents: Math.max(0, cents(payment.order.total - payment.order.returnedAmount) - payment.order.creditPayments.reduce((sum, entry) => sum + entry.amountCents, 0)) } })) });
    }
    const customerId = params.get('customerId');
    const openOnly = params.get('open') === '1';
    if (!customerId && !openOnly) return NextResponse.json({ error: 'العميل مطلوب' }, { status: 400 });
    const orders = await prisma.salesOrder.findMany({ where: { ...(customerId ? { customerId } : {}), paymentMethod: 'DEFERRED', status: { in: ['COMPLETED', 'REFUNDED'] } }, orderBy: { createdAt: 'desc' }, include: { customer: { select: { name: true } }, creditPayments: { orderBy: { createdAt: 'desc' } } } });
    const balances = orders.map(order => ({ ...order, outstandingCents: Math.max(0, cents(order.total - order.returnedAmount) - order.creditPayments.reduce((sum, payment) => sum + payment.amountCents, 0)) }));
    return NextResponse.json({ orders: openOnly ? balances.filter(order => order.outstandingCents > 0) : balances });
  } catch (error) {
    console.error('Credit balance error:', error);
    return NextResponse.json({ error: 'الآجل غير متاح؛ يلزم تجهيز قاعدة البيانات.' }, { status: 503 });
  }
}

export async function POST(request: Request) {
  try {
    const { id, orderId, shiftId, amountCents, paymentMethod } = await request.json();
    if (![id, orderId, shiftId].every(x => typeof x === 'string' && x) || !Number.isSafeInteger(amountCents) || amountCents <= 0 || !methods.includes(paymentMethod)) throw new CreditValidationError('بيانات السداد غير صالحة');
    const result = await prisma.$transaction(async tx => {
      const prior = await tx.creditPayment.findUnique({ where: { id } });
      if (prior) {
        if (prior.orderId !== orderId || prior.shiftId !== shiftId || prior.amountCents !== amountCents || prior.paymentMethod !== paymentMethod || prior.kind !== 'PAYMENT') throw new CreditValidationError('رقم عملية السداد مستخدم لبيانات مختلفة');
        return prior;
      }
      const openShift = await tx.shift.updateMany({ where: { id: shiftId, closedAt: null }, data: { floatCash: { increment: 0 } } });
      if (!openShift.count) throw new CreditValidationError('يلزم وردية مفتوحة لتسجيل السداد');
      // Updating the same value obtains an order row lock before reading balances.
      const locked = await tx.salesOrder.updateMany({ where: { id: orderId, paymentMethod: 'DEFERRED' }, data: { paymentMethod: 'DEFERRED' } });
      if (!locked.count) throw new CreditValidationError('فاتورة الآجل غير موجودة');
      const concurrentPrior = await tx.creditPayment.findUnique({ where: { id } });
      if (concurrentPrior) {
        if (concurrentPrior.orderId !== orderId || concurrentPrior.shiftId !== shiftId || concurrentPrior.amountCents !== amountCents || concurrentPrior.paymentMethod !== paymentMethod || concurrentPrior.kind !== 'PAYMENT') throw new CreditValidationError('رقم عملية السداد مستخدم لبيانات مختلفة');
        return concurrentPrior;
      }
      const order = await tx.salesOrder.findUniqueOrThrow({ where: { id: orderId }, include: { creditPayments: true } });
      const shift = await tx.shift.findUnique({ where: { id: shiftId } });
      if (!shift || shift.closedAt || !order.customerId || !['COMPLETED', 'REFUNDED'].includes(order.status)) throw new CreditValidationError('يلزم عميل مسجل ووردية مفتوحة');
      const remaining = cents(order.total - order.returnedAmount) - order.creditPayments.reduce((sum, payment) => sum + payment.amountCents, 0);
      if (amountCents > remaining) throw new CreditValidationError('مبلغ السداد أكبر من الدين المتبقي');
      return tx.creditPayment.create({ data: { id, orderId, shiftId, amountCents, paymentMethod, kind: 'PAYMENT' } });
    });
    return NextResponse.json({ success: true, payment: result });
  } catch (error) {
    console.error('Credit payment error:', error);
    if (error instanceof CreditValidationError) return NextResponse.json({ error: error.message, definitive: true }, { status: 400 });
    return NextResponse.json({ error: 'تعذر التأكد من السداد؛ أعد التحقق من نفس العملية.' }, { status: 503 });
  }
}
