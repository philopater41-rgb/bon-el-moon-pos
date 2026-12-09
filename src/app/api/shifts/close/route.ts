import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function POST(request: Request) {
  try {
    const { shiftId, closedCash, closedInstaPay, closedVisa, closedVodafoneCash, closedCashOut } = await request.json();

    if (!shiftId) {
      return NextResponse.json({ error: 'Shift ID is required' }, { status: 400 });
    }

    const updatedShift = await prisma.$transaction(async tx => {
    const lock = await tx.shift.updateMany({ where: { id: shiftId, closedAt: null }, data: { floatCash: { increment: 0 } } });
    if (!lock.count) throw new Error('الوردية غير موجودة أو تم تقفيلها بالفعل');
    const shift = await tx.shift.findUnique({
      where: { id: shiftId },
      include: {
        orders: {
          where: { status: { in: ['COMPLETED', 'REFUNDED'] } },
        },
        transactions: true,
        returns: true,
        creditPayments: true,
      },
    });

    if (!shift) {
      throw new Error('الوردية غير موجودة');
    }

    if (shift.closedAt) {
      throw new Error('تم تقفيل الوردية بالفعل');
    }

    // 1. Calculate sales by payment method (net of returns)
    let salesCash = 0;
    let salesInstaPay = 0;
    let salesVisa = 0;
    let salesVodafoneCash = 0;
    let salesCashOut = 0;
    let visaCashOutReceived = 0;

    for (const order of shift.orders) {
      const netTotal = order.total;
      if (order.paymentMethod === 'CASH') {
        salesCash += netTotal;
      } else if (order.paymentMethod === 'INSTAPAY') {
        salesInstaPay += netTotal;
      } else if (order.paymentMethod === 'VISA') {
        salesVisa += netTotal;
      } else if (order.paymentMethod === 'VODAFONE_CASH') {
        salesVodafoneCash += netTotal;
      } else if (order.paymentMethod === 'CASH_OUT') {
        const handedCash = order.cashOutAmount || netTotal;
        salesCashOut += handedCash;
        visaCashOutReceived += netTotal; // Total swiped on Visa machine including fee
      }
    }

    // Refunds affect the shift and payment method actually used for the refund.
    for (const refund of shift.returns) {
      if (refund.paymentMethod === 'CASH') salesCash -= refund.refundAmount;
      else if (refund.paymentMethod === 'VISA') salesVisa -= refund.refundAmount;
      else if (refund.paymentMethod === 'INSTAPAY') salesInstaPay -= refund.refundAmount;
      else if (refund.paymentMethod === 'VODAFONE_CASH') salesVodafoneCash -= refund.refundAmount;
    }
    for (const payment of shift.creditPayments) {
      const amount = payment.amountCents / 100;
      if (payment.paymentMethod === 'CASH') salesCash += amount;
      else if (payment.paymentMethod === 'VISA') salesVisa += amount;
      else if (payment.paymentMethod === 'INSTAPAY') salesInstaPay += amount;
      else if (payment.paymentMethod === 'VODAFONE_CASH') salesVodafoneCash += amount;
    }

    // 2. Calculate cash transactions impact (ignoring return payouts to prevent double-deduction)
    let cashTxImpact = 0;
    for (const tx of shift.transactions) {
      if (tx.reason?.startsWith('مرتجع فاتورة')) {
        continue; // Already deducted in net sales
      }
      if (tx.type === 'PAYIN') {
        cashTxImpact += tx.amount;
      } else if (tx.type === 'PAYOUT') {
        cashTxImpact -= tx.amount;
      }
    }

    // Expected drawer cash: float + cash sales - cash handed out + other cash movements
    const expectedCash = shift.floatCash + salesCash - salesCashOut + cashTxImpact;
    const expectedInstaPay = salesInstaPay;
    const expectedVisa = salesVisa + visaCashOutReceived;
    const expectedVodafoneCash = salesVodafoneCash;
    const expectedCashOut = salesCashOut;

    // Actual inputs from user
    const actCash = parseFloat(closedCash) || 0;
    const actInstaPay = parseFloat(closedInstaPay) || 0;
    const actVisa = parseFloat(closedVisa) || 0;
    const actVodafoneCash = parseFloat(closedVodafoneCash) || 0;
    const actCashOut = parseFloat(closedCashOut) || 0;

    // Variances
    const varianceCash = actCash - expectedCash;
    const varianceInstaPay = actInstaPay - expectedInstaPay;
    const varianceVisa = actVisa - expectedVisa;
    const varianceVodafoneCash = actVodafoneCash - expectedVodafoneCash;

    // Update shift
    return tx.shift.update({
      where: { id: shiftId },
      data: {
        closedAt: new Date(),
        closedCash: actCash,
        closedInstaPay: actInstaPay,
        closedVisa: actVisa,
        closedVodafoneCash: actVodafoneCash,
        closedCashOut: actCashOut,
        expectedCash,
        expectedInstaPay,
        expectedVisa,
        expectedVodafoneCash,
        expectedCashOut,
        varianceCash,
        varianceInstaPay,
        varianceVisa,
        varianceVodafoneCash,
      },
      include: {
        user: {
          select: { id: true, name: true, role: true },
        },
      },
    });
    });

    return NextResponse.json({ shift: updatedShift });
  } catch (error) {
    console.error('Close shift error:', error);
    if (error instanceof Error && (error.message === 'تم تقفيل الوردية بالفعل' || error.message === 'الوردية غير موجودة أو تم تقفيلها بالفعل' || error.message === 'الوردية غير موجودة')) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

