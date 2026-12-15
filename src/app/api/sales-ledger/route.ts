import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { salesRevenue } from '@/lib/sales-math';
import { netOrderCost } from '@/lib/net-order-cost';
import {
  buildLedgerCollectionBreakdown,
  emptyCreditMethodTotals,
  emptyPaymentTotals,
  roundLedgerAmount,
  type CreditMethodTotals,
  type PaymentMethodTotals,
} from '@/lib/ledger-breakdown';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const dateQuery = searchParams.get('date'); // e.g. "2026-09-04"
    const monthQuery = searchParams.get('month'); // e.g. "2026-09"

    const now = new Date();

    const cairoDateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });

    const getBusinessDateStr = (date: Date, monthly = false) => {
      const parts = Object.fromEntries(
        cairoDateParts
          .formatToParts(date)
          .filter((part) => part.type !== 'literal')
          .map((part) => [part.type, part.value])
      );
      return monthly ? `${parts.year}-${parts.month}` : `${parts.year}-${parts.month}-${parts.day}`;
    };

    const todayStr = getBusinessDateStr(now, false);
    const thisMonthStr = getBusinessDateStr(now, true);

    const formatArabicDay = (date: Date) => {
      return new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      }).format(date);
    };

    const formatArabicMonth = (date: Date) => {
      return new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: 'long',
      }).format(date);
    };

    // Helper: calculate recipe cost (COGS) for an order
    const calculateOrderCOGS = (order: {
      returns: Array<{ restockItems: boolean; items: Array<{ itemId: string; quantity: number }> }>;
      items: Array<{
        itemId: string;
        qty: number;
        item?: {
          cost?: number;
          operatingCost?: number;
          recipe?: Array<{
            quantity: number;
            rawMaterial: {
              name: string;
              costPerPurchaseUnit: number;
              conversionFactor: number;
            };
          }>;
        } | null;
      }>;
    }) => {
      const costs: Array<{ itemId: string; qty: number; unitCost: number }> = [];
      for (const oi of order.items) {
        let itemUnitCost = 0;
        if (oi.item?.recipe && oi.item.recipe.length > 0) {
          const hasIngredients = oi.item.recipe.some(r => !/\[product-stock:[^\]]+\]$/.test(r.rawMaterial.name));
          for (const r of oi.item.recipe) {
            if (hasIngredients && /\[product-stock:[^\]]+\]$/.test(r.rawMaterial.name)) continue;
            const costPerDeduct =
              r.rawMaterial.conversionFactor > 0
                ? (r.rawMaterial.costPerPurchaseUnit || 0) / r.rawMaterial.conversionFactor
                : 0;
            itemUnitCost += r.quantity * costPerDeduct;
          }
        } else if (oi.item && typeof oi.item.cost === 'number' && oi.item.cost > 0) {
          itemUnitCost = oi.item.cost;
        }
        itemUnitCost += oi.item?.operatingCost || 0;
        costs.push({ itemId: oi.itemId, qty: oi.qty, unitCost: itemUnitCost });
      }
      return netOrderCost(costs, order.returns);
    };

    // If specific date or month is requested, return detailed orders list for that period
    if (dateQuery || monthQuery) {
      const period = dateQuery || monthQuery!;
      if (!(dateQuery ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}$/).test(period)) {
        return NextResponse.json({ error: 'تاريخ غير صالح' }, { status: 400 });
      }
      const start = new Date(`${period}${dateQuery ? '' : '-01'}T00:00:00Z`);
      if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, period.length) !== period) {
        return NextResponse.json({ error: 'تاريخ غير صالح' }, { status: 400 });
      }
      const end = new Date(start);
      if (dateQuery) end.setUTCDate(end.getUTCDate() + 1);
      else end.setUTCMonth(end.getUTCMonth() + 1);
      // Include a UTC margin, then filter exactly in Cairo time below (including DST).
      const range = { gte: new Date(start.getTime() - 86400000), lt: new Date(end.getTime() + 86400000) };
      const [allOrders, allReturns, periodPayments] = await Promise.all([
        prisma.salesOrder.findMany({
          where: {
            status: { in: ['COMPLETED', 'REFUNDED'] },
            createdAt: range,
          },
          orderBy: { createdAt: 'desc' },
          include: {
            shift: {
              select: {
                id: true,
                cashierName: true,
                openedAt: true,
                user: { select: { name: true, username: true } },
              },
            },
            table: { select: { id: true, name: true } },
            customer: { select: { id: true, name: true, phone: true, type: true } },
            creditPayments: { select: { amountCents: true, paymentMethod: true } },
            returns: { include: { items: { include: { item: { select: { name: true } } } } } },
            items: {
              include: {
                item: {
                  select: {
                    id: true,
                    name: true,
                    price: true,
                    cost: true,
                    operatingCost: true,
                    recipe: {
                      include: {
                        rawMaterial: {
                          select: {
                            name: true, costPerPurchaseUnit: true,
                            conversionFactor: true,
                          },
                        },
                      },
                    },
                  },
                },
                modifiers: {
                  include: { modifier: { select: { id: true, name: true, priceImpact: true } } },
                },
              },
            },
          },
        }),
        prisma.orderReturn.findMany({
          where: { createdAt: range },
          select: {
            id: true,
            refundAmount: true,
            createdAt: true,
          },
        }),
        prisma.creditPayment.findMany({ where: { createdAt: range }, select: { createdAt: true, amountCents: true, paymentMethod: true } }),
      ]);

      const filteredOrders = allOrders.filter((order) => {
        const orderDate = order.createdAt;
        if (dateQuery) {
          return getBusinessDateStr(orderDate, false) === dateQuery;
        }
        if (monthQuery) {
          return getBusinessDateStr(orderDate, true) === monthQuery;
        }
        return true;
      });

      const filteredReturns = allReturns.filter((ret) => {
        const retDate = ret.createdAt;
        if (dateQuery) {
          return getBusinessDateStr(retDate, false) === dateQuery;
        }
        if (monthQuery) {
          return getBusinessDateStr(retDate, true) === monthQuery;
        }
        return true;
      });

      let totalSales = 0;
      let totalDiscounts = 0;
      let totalNet = 0;
      let totalCOGS = 0;
      let deferredSales = 0;
      let creditCollections = 0;
      const creditCollectionsByMethod: Record<string, number> = emptyCreditMethodTotals();
      const paymentBreakdown: Record<string, number> = emptyPaymentTotals();
      for (const payment of periodPayments) {
        if (getBusinessDateStr(payment.createdAt, !dateQuery) === period && paymentBreakdown[payment.paymentMethod] !== undefined) {
          const amount = payment.amountCents / 100;
          paymentBreakdown[payment.paymentMethod] += amount;
          creditCollections += amount;
          if (creditCollectionsByMethod[payment.paymentMethod] !== undefined) {
            creditCollectionsByMethod[payment.paymentMethod] += amount;
          }
        }
      }

      filteredOrders.forEach((o) => {
        const net = salesRevenue(o);
        const tender = o.total - (o.returnedAmount || 0);
        totalSales += o.paymentMethod === 'CASH_OUT' ? net : (o.subtotal || o.total);
        totalDiscounts += o.discount || 0;
        totalNet += net;
        if (o.paymentMethod === 'DEFERRED') {
          deferredSales += net;
        }
        totalCOGS += calculateOrderCOGS(o);
        if (o.paymentMethod && paymentBreakdown[o.paymentMethod] !== undefined) {
          paymentBreakdown[o.paymentMethod] += tender;
        }
      });

      const returnsAmount = filteredReturns.reduce((sum, r) => sum + r.refundAmount, 0);
      const returnsCount = filteredReturns.length;
      const netProfit = totalNet - totalCOGS;

      return NextResponse.json({
        period: dateQuery ? { type: 'day', value: dateQuery } : { type: 'month', value: monthQuery },
        summary: {
          ordersCount: filteredOrders.length,
          totalSales: roundLedgerAmount(totalSales),
          totalDiscounts: roundLedgerAmount(totalDiscounts),
          totalNet: roundLedgerAmount(totalNet),
          returnsAmount: roundLedgerAmount(returnsAmount),
          returnsCount,
          cogs: roundLedgerAmount(totalCOGS),
          netProfit: roundLedgerAmount(netProfit),
          avgTicket: filteredOrders.length > 0 ? roundLedgerAmount(totalNet / filteredOrders.length) : 0,
          paymentBreakdown,
          ...buildLedgerCollectionBreakdown({
            totalNet,
            deferredSales,
            creditCollections,
            creditCollectionsByMethod,
            payments: paymentBreakdown,
          }),
        },
        orders: filteredOrders,
      });
    }

    // Default: Aggregate all orders into Days & Months summaries with Profit & Returns
    const [orders, allReturns, creditPayments] = await Promise.all([
      prisma.salesOrder.findMany({
        where: {
          status: { in: ['COMPLETED', 'REFUNDED'] },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          receiptNumber: true,
          subtotal: true,
          discount: true,
          total: true,
          returnedAmount: true,
          cashOutFee: true,
          paymentMethod: true,
          createdAt: true,
          returns: { select: { restockItems: true, items: { select: { itemId: true, quantity: true } } } },
          items: {
            select: {
              itemId: true,
              qty: true,
              totalPrice: true,
              item: {
                select: {
                  cost: true,
                  operatingCost: true,
                  recipe: {
                    select: {
                      quantity: true,
                      rawMaterial: {
                        select: {
                          name: true, costPerPurchaseUnit: true,
                          conversionFactor: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.orderReturn.findMany({
        select: {
          id: true,
          refundAmount: true,
          createdAt: true,
        },
      }),
      prisma.creditPayment.findMany({ select: { createdAt: true, amountCents: true, paymentMethod: true } }),
    ]);

    const daysMap = new Map<
      string,
      {
        date: string; // YYYY-MM-DD
        dayNameAr: string;
        rawDate: Date;
        ordersCount: number;
        totalSales: number;
        totalDiscounts: number;
        totalNet: number;
        deferredSales: number;
        creditCollections: number;
        creditCollectionsByMethod: CreditMethodTotals;
        returnsAmount: number;
        returnsCount: number;
        cogs: number;
        netProfit: number;
        payments: PaymentMethodTotals & Record<string, number>;
      }
    >();

    const monthsMap = new Map<
      string,
      {
        month: string; // YYYY-MM
        monthNameAr: string;
        rawDate: Date;
        daysSet: Set<string>;
        ordersCount: number;
        totalSales: number;
        totalDiscounts: number;
        totalNet: number;
        deferredSales: number;
        creditCollections: number;
        creditCollectionsByMethod: CreditMethodTotals;
        returnsAmount: number;
        returnsCount: number;
        cogs: number;
        netProfit: number;
        payments: PaymentMethodTotals & Record<string, number>;
      }
    >();

    let grandTotalSales = 0;
    let grandTotalDiscounts = 0;
    let grandTotalNet = 0;
    let grandTotalCOGS = 0;
    let grandDeferredSales = 0;
    let grandCreditCollections = 0;
    const grandCreditByMethod: CreditMethodTotals & Record<string, number> = emptyCreditMethodTotals();
    const grandPayments: PaymentMethodTotals & Record<string, number> = emptyPaymentTotals();

    // 1. Process Orders
    for (const order of orders) {
      const orderDate = order.createdAt;
      const dayKey = getBusinessDateStr(orderDate, false);
      const monthKey = getBusinessDateStr(orderDate, true);

      const net = salesRevenue(order);
      const tender = order.total - (order.returnedAmount || 0);
      const gross = order.paymentMethod === 'CASH_OUT' ? net : (order.subtotal || order.total);
      const disc = order.discount || 0;
      const orderCogs = calculateOrderCOGS(order);
      const isDeferred = order.paymentMethod === 'DEFERRED';

      grandTotalSales += gross;
      grandTotalDiscounts += disc;
      grandTotalNet += net;
      if (isDeferred) grandDeferredSales += net;
      grandTotalCOGS += orderCogs;

      if (order.paymentMethod && grandPayments[order.paymentMethod] !== undefined) {
        grandPayments[order.paymentMethod] += tender;
      }

      // Group by Day
      if (!daysMap.has(dayKey)) {
        daysMap.set(dayKey, {
          date: dayKey,
          dayNameAr: formatArabicDay(orderDate),
          rawDate: orderDate,
          ordersCount: 0,
          totalSales: 0,
          totalDiscounts: 0,
          totalNet: 0,
          deferredSales: 0,
          creditCollections: 0,
          creditCollectionsByMethod: emptyCreditMethodTotals(),
          returnsAmount: 0,
          returnsCount: 0,
          cogs: 0,
          netProfit: 0,
          payments: emptyPaymentTotals(),
        });
      }
      const dayObj = daysMap.get(dayKey)!;
      dayObj.ordersCount += 1;
      dayObj.totalSales += gross;
      dayObj.totalDiscounts += disc;
      dayObj.totalNet += net;
      if (isDeferred) dayObj.deferredSales += net;
      dayObj.cogs += orderCogs;
      dayObj.netProfit += net - orderCogs;
      if (order.paymentMethod && dayObj.payments[order.paymentMethod] !== undefined) {
        dayObj.payments[order.paymentMethod] += tender;
      }

      // Group by Month
      if (!monthsMap.has(monthKey)) {
        monthsMap.set(monthKey, {
          month: monthKey,
          monthNameAr: formatArabicMonth(orderDate),
          rawDate: orderDate,
          daysSet: new Set<string>(),
          ordersCount: 0,
          totalSales: 0,
          totalDiscounts: 0,
          totalNet: 0,
          deferredSales: 0,
          creditCollections: 0,
          creditCollectionsByMethod: emptyCreditMethodTotals(),
          returnsAmount: 0,
          returnsCount: 0,
          cogs: 0,
          netProfit: 0,
          payments: emptyPaymentTotals(),
        });
      }
      const monthObj = monthsMap.get(monthKey)!;
      monthObj.daysSet.add(dayKey);
      monthObj.ordersCount += 1;
      monthObj.totalSales += gross;
      monthObj.totalDiscounts += disc;
      monthObj.totalNet += net;
      if (isDeferred) monthObj.deferredSales += net;
      monthObj.cogs += orderCogs;
      monthObj.netProfit += net - orderCogs;
      if (order.paymentMethod && monthObj.payments[order.paymentMethod] !== undefined) {
        monthObj.payments[order.paymentMethod] += tender;
      }
    }

    // Credit settlements are collected on the payment date, without another sale.
    for (const payment of creditPayments) {
      if (grandPayments[payment.paymentMethod] === undefined) continue;
      const dayKey = getBusinessDateStr(payment.createdAt, false), monthKey = getBusinessDateStr(payment.createdAt, true);
      const amount = payment.amountCents / 100;
      grandPayments[payment.paymentMethod] += amount;
      grandCreditCollections += amount;
      if (grandCreditByMethod[payment.paymentMethod] !== undefined) grandCreditByMethod[payment.paymentMethod] += amount;
      if (!daysMap.has(dayKey)) daysMap.set(dayKey, { date: dayKey, dayNameAr: formatArabicDay(payment.createdAt), rawDate: payment.createdAt, ordersCount: 0, totalSales: 0, totalDiscounts: 0, totalNet: 0, deferredSales: 0, creditCollections: 0, creditCollectionsByMethod: emptyCreditMethodTotals(), returnsAmount: 0, returnsCount: 0, cogs: 0, netProfit: 0, payments: emptyPaymentTotals() });
      if (!monthsMap.has(monthKey)) monthsMap.set(monthKey, { month: monthKey, monthNameAr: formatArabicMonth(payment.createdAt), rawDate: payment.createdAt, daysSet: new Set<string>(), ordersCount: 0, totalSales: 0, totalDiscounts: 0, totalNet: 0, deferredSales: 0, creditCollections: 0, creditCollectionsByMethod: emptyCreditMethodTotals(), returnsAmount: 0, returnsCount: 0, cogs: 0, netProfit: 0, payments: emptyPaymentTotals() });
      const dayEntry = daysMap.get(dayKey)!;
      const monthEntry = monthsMap.get(monthKey)!;
      dayEntry.payments[payment.paymentMethod] += amount;
      dayEntry.creditCollections += amount;
      monthEntry.payments[payment.paymentMethod] += amount;
      monthEntry.creditCollections += amount;
      if (payment.paymentMethod === 'CASH' || payment.paymentMethod === 'VISA' || payment.paymentMethod === 'INSTAPAY' || payment.paymentMethod === 'VODAFONE_CASH') {
        dayEntry.creditCollectionsByMethod[payment.paymentMethod] += amount;
        monthEntry.creditCollectionsByMethod[payment.paymentMethod] += amount;
      }
      monthEntry.daysSet.add(dayKey);
    }

    // 2. Process Returns
    let grandReturnsAmount = 0;
    for (const ret of allReturns) {
      const retDate = ret.createdAt;
      const dayKey = getBusinessDateStr(retDate, false);
      const monthKey = getBusinessDateStr(retDate, true);
      grandReturnsAmount += ret.refundAmount;

      if (daysMap.has(dayKey)) {
        const dayObj = daysMap.get(dayKey)!;
        dayObj.returnsAmount += ret.refundAmount;
        dayObj.returnsCount += 1;
      }

      if (monthsMap.has(monthKey)) {
        const monthObj = monthsMap.get(monthKey)!;
        monthObj.returnsAmount += ret.refundAmount;
        monthObj.returnsCount += 1;
      }
    }

    const days = Array.from(daysMap.values())
      .map((d) => ({
        ...d,
        totalSales: roundLedgerAmount(d.totalSales),
        totalDiscounts: roundLedgerAmount(d.totalDiscounts),
        totalNet: roundLedgerAmount(d.totalNet),
        returnsAmount: roundLedgerAmount(d.returnsAmount),
        cogs: roundLedgerAmount(d.cogs),
        netProfit: roundLedgerAmount(d.netProfit),
        avgTicket: d.ordersCount > 0 ? roundLedgerAmount(d.totalNet / d.ordersCount) : 0,
        ...buildLedgerCollectionBreakdown(d),
      }))
      .sort((a, b) => b.date.localeCompare(a.date));

    const months = Array.from(monthsMap.values())
      .map((m) => ({
        month: m.month,
        monthNameAr: m.monthNameAr,
        activeDaysCount: m.daysSet.size,
        ordersCount: m.ordersCount,
        totalSales: roundLedgerAmount(m.totalSales),
        totalDiscounts: roundLedgerAmount(m.totalDiscounts),
        totalNet: roundLedgerAmount(m.totalNet),
        returnsAmount: roundLedgerAmount(m.returnsAmount),
        returnsCount: m.returnsCount,
        cogs: roundLedgerAmount(m.cogs),
        netProfit: roundLedgerAmount(m.netProfit),
        avgTicket: m.ordersCount > 0 ? roundLedgerAmount(m.totalNet / m.ordersCount) : 0,
        payments: m.payments,
        ...buildLedgerCollectionBreakdown(m),
      }))
      .sort((a, b) => b.month.localeCompare(a.month));

    // Default summaries for today and this month
    const defaultSummary = {
      ordersCount: 0,
      totalSales: 0,
      totalDiscounts: 0,
      totalNet: 0,
      deferredSales: 0,
      immediateNetSales: 0,
      creditCollections: 0,
      creditCollectionsByMethod: emptyCreditMethodTotals(),
      totalCollected: 0,
      returnsAmount: 0,
      returnsCount: 0,
      cogs: 0,
      netProfit: 0,
      avgTicket: 0,
      payments: emptyPaymentTotals(),
    };

    const todayEntry = daysMap.get(todayStr);
    const todaySummary = todayEntry
      ? {
          ...todayEntry,
          date: todayStr,
          totalSales: roundLedgerAmount(todayEntry.totalSales),
          totalDiscounts: roundLedgerAmount(todayEntry.totalDiscounts),
          totalNet: roundLedgerAmount(todayEntry.totalNet),
          returnsAmount: roundLedgerAmount(todayEntry.returnsAmount),
          cogs: roundLedgerAmount(todayEntry.cogs),
          netProfit: roundLedgerAmount(todayEntry.netProfit),
          avgTicket: todayEntry.ordersCount > 0 ? roundLedgerAmount(todayEntry.totalNet / todayEntry.ordersCount) : 0,
          ...buildLedgerCollectionBreakdown(todayEntry),
        }
      : {
          ...defaultSummary,
          date: todayStr,
          dayNameAr: formatArabicDay(now),
        };

    const monthEntry = monthsMap.get(thisMonthStr);
    const monthSummary = monthEntry
      ? {
          ...monthEntry,
          month: thisMonthStr,
          activeDaysCount: monthEntry.daysSet.size,
          totalSales: roundLedgerAmount(monthEntry.totalSales),
          totalDiscounts: roundLedgerAmount(monthEntry.totalDiscounts),
          totalNet: roundLedgerAmount(monthEntry.totalNet),
          returnsAmount: roundLedgerAmount(monthEntry.returnsAmount),
          cogs: roundLedgerAmount(monthEntry.cogs),
          netProfit: roundLedgerAmount(monthEntry.netProfit),
          avgTicket: monthEntry.ordersCount > 0 ? roundLedgerAmount(monthEntry.totalNet / monthEntry.ordersCount) : 0,
          ...buildLedgerCollectionBreakdown(monthEntry),
        }
      : {
          ...defaultSummary,
          month: thisMonthStr,
          monthNameAr: formatArabicMonth(now),
          activeDaysCount: 0,
        };

    const grandNetProfit = grandTotalNet - grandTotalCOGS;

    return NextResponse.json({
      grandTotals: {
        ordersCount: orders.length,
        totalSales: roundLedgerAmount(grandTotalSales),
        totalDiscounts: roundLedgerAmount(grandTotalDiscounts),
        totalNet: roundLedgerAmount(grandTotalNet),
        returnsAmount: roundLedgerAmount(grandReturnsAmount),
        returnsCount: allReturns.length,
        cogs: roundLedgerAmount(grandTotalCOGS),
        netProfit: roundLedgerAmount(grandNetProfit),
        avgTicket: orders.length > 0 ? roundLedgerAmount(grandTotalNet / orders.length) : 0,
        payments: grandPayments,
        ...buildLedgerCollectionBreakdown({
          totalNet: grandTotalNet,
          deferredSales: grandDeferredSales,
          creditCollections: grandCreditCollections,
          creditCollectionsByMethod: grandCreditByMethod,
          payments: grandPayments,
        }),
        daysCount: days.length,
        monthsCount: months.length,
      },
      todaySummary,
      monthSummary,
      days,
      months,
    });
  } catch (error) {
    console.error('GET sales ledger error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
