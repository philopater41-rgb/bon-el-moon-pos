import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { salesRevenue } from '@/lib/sales-math';
import { netOrderCost } from '@/lib/net-order-cost';

export async function GET() {
  try {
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

    // 1. Active Shift Info
    const activeShift = await prisma.shift.findFirst({
      where: { closedAt: null },
      include: {
        user: { select: { name: true } },
        orders: { where: { status: { in: ['COMPLETED', 'REFUNDED'] } }, select: { paymentMethod: true, total: true, cashOutAmount: true } },
        returns: { select: { paymentMethod: true, refundAmount: true } },
        creditPayments: { select: { paymentMethod: true, amountCents: true } },
        transactions: { select: { type: true, amount: true, reason: true } },
      },
    });
    const activeShiftExpectedLive = (() => {
      if (!activeShift) return 0;
      let cash = activeShift.floatCash || 0;
      for (const order of activeShift.orders) {
        if (order.paymentMethod === 'CASH') cash += order.total;
        else if (order.paymentMethod === 'CASH_OUT') cash -= (order.cashOutAmount || order.total);
      }
      for (const ret of activeShift.returns) {
        if (ret.paymentMethod === 'CASH') cash -= ret.refundAmount;
      }
      for (const payment of activeShift.creditPayments) {
        if (payment.paymentMethod === 'CASH') cash += payment.amountCents / 100;
      }
      for (const tx of activeShift.transactions) {
        if (tx.reason?.startsWith('مرتجع فاتورة')) continue;
        if (tx.type === 'PAYIN') cash += tx.amount;
        else if (tx.type === 'PAYOUT') cash -= tx.amount;
      }
      return Number(cash.toFixed(2));
    })();

    // 2. Fetch all completed orders with shift & items & recipes
    const completedOrders = await prisma.salesOrder.findMany({
      where: { status: { in: ['COMPLETED', 'REFUNDED'] } },
      orderBy: { createdAt: 'desc' },
      include: {
        shift: { select: { id: true, openedAt: true, cashierName: true, user: { select: { name: true } } } },
        customer: { select: { id: true, name: true, type: true } },
        returns: { select: { restockItems: true, items: { select: { itemId: true, quantity: true } } } },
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
                        name: true,
                        costPerPurchaseUnit: true,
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
    });

    // Helper: determine the operating business date of an order
    const getOrderOperatingDate = (order: { shift?: { openedAt: Date } | null; createdAt: Date }) => {
      return order.shift?.openedAt || order.createdAt;
    };

    // Filter today's and this month's orders
    const todayOrders: typeof completedOrders = [];
    const monthOrders: typeof completedOrders = [];

    for (const order of completedOrders) {
      const opDate = getOrderOperatingDate(order);
      const dayKey = getBusinessDateStr(opDate, false);
      const monthKey = getBusinessDateStr(opDate, true);

      const isTodayOrder = dayKey === todayStr || (activeShift && order.shiftId === activeShift.id);
      const isMonthOrder = monthKey === thisMonthStr || isTodayOrder;

      if (isTodayOrder) todayOrders.push(order);
      if (isMonthOrder) monthOrders.push(order);
    }

    const todaySales = todayOrders.reduce((sum, order) => sum + salesRevenue(order), 0);
    const monthlySales = monthOrders.reduce((sum, order) => sum + salesRevenue(order), 0);

    const todayOrdersCount = todayOrders.length;
    const monthlyOrdersCount = monthOrders.length;
    const todayAvgTicket = todayOrdersCount > 0 ? Number((todaySales / todayOrdersCount).toFixed(2)) : 0;
    const monthlyAvgTicket = monthlyOrdersCount > 0 ? Number((monthlySales / monthlyOrdersCount).toFixed(2)) : 0;

    // 3. Multi-Payment Breakdown (Today)
    const paymentBreakdownToday: Record<string, number> = {
      cash: 0,
      visa: 0,
      instapay: 0,
      vodafoneCash: 0,
      cashOut: 0,
    };

    for (const order of todayOrders) {
      const netTotal = order.total - (order.returnedAmount || 0);
      if (order.paymentMethod === 'CASH') paymentBreakdownToday.cash += netTotal;
      else if (order.paymentMethod === 'VISA') paymentBreakdownToday.visa += netTotal;
      else if (order.paymentMethod === 'INSTAPAY') paymentBreakdownToday.instapay += netTotal;
      else if (order.paymentMethod === 'VODAFONE_CASH') paymentBreakdownToday.vodafoneCash += netTotal;
      else if (order.paymentMethod === 'CASH_OUT') paymentBreakdownToday.cashOut += netTotal;
    }
    // Settlements are cash received today, not a second sale or a second profit.
    const settlements = await prisma.creditPayment.findMany({ where: { OR: [{ shift: { openedAt: { gte: new Date(now.getTime() - 3 * 86400000) } } }, ...(activeShift ? [{ shiftId: activeShift.id }] : [])] }, include: { shift: { select: { openedAt: true } } } });
    for (const payment of settlements) {
      if (getBusinessDateStr(payment.shift.openedAt, false) !== todayStr && payment.shiftId !== activeShift?.id) continue;
      const amount = payment.amountCents / 100;
      if (payment.paymentMethod === 'CASH') paymentBreakdownToday.cash += amount;
      else if (payment.paymentMethod === 'VISA') paymentBreakdownToday.visa += amount;
      else if (payment.paymentMethod === 'INSTAPAY') paymentBreakdownToday.instapay += amount;
      else if (payment.paymentMethod === 'VODAFONE_CASH') paymentBreakdownToday.vodafoneCash += amount;
    }

    // 4. Discounts Breakdown (Today & Month)
    const todayDiscounts = todayOrders.reduce((sum, o) => sum + (o.discount || 0), 0);
    const monthlyDiscounts = monthOrders.reduce((sum, o) => sum + (o.discount || 0), 0);

    const discountsByReason: Record<string, { count: number; totalAmount: number }> = {};
    for (const o of monthOrders) {
      if (o.discount && o.discount > 0) {
        const reason = o.discountReason || 'خصم مباشر';
        if (!discountsByReason[reason]) {
          discountsByReason[reason] = { count: 0, totalAmount: 0 };
        }
        discountsByReason[reason].count += 1;
        discountsByReason[reason].totalAmount += o.discount;
      }
    }

    // 5. Returns (Today & Month)
    const [allReturns, allWastage] = await Promise.all([
      prisma.orderReturn.findMany({
        take: 50,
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
          items: { include: { item: { select: { name: true } } } },
        },
      }),
      prisma.wastageLog.findMany({
        take: 50,
        orderBy: { createdAt: 'desc' },
        include: {
          rawMaterial: { select: { name: true, deductUnit: true } },
        },
      }),
    ]);

    const todayReturnsCount = allReturns.filter((r) => getBusinessDateStr(r.createdAt, false) === todayStr).length;
    const todayReturnsAmount = allReturns
      .filter((r) => getBusinessDateStr(r.createdAt, false) === todayStr)
      .reduce((sum, r) => sum + r.refundAmount, 0);

    const monthlyReturnsAmount = allReturns
      .filter((r) => getBusinessDateStr(r.createdAt, true) === thisMonthStr)
      .reduce((sum, r) => sum + r.refundAmount, 0);

    // 6. True Cost (COGS) calculation from recipes
    const calculateOrderCOGS = (order: typeof completedOrders[0]) => {
      const costs: Array<{ itemId: string; qty: number; unitCost: number }> = [];
      for (const oi of order.items) {
        let itemUnitCost = 0;
        if (oi.item.recipe && oi.item.recipe.length > 0) {
          const hasIngredients = oi.item.recipe.some(r => !r.rawMaterial.name.endsWith(`[product-stock:${oi.item.id}]`));
          for (const r of oi.item.recipe) {
            if (hasIngredients && r.rawMaterial.name.endsWith(`[product-stock:${oi.item.id}]`)) continue;
            const costPerDeduct =
              r.rawMaterial.conversionFactor > 0
                ? (r.rawMaterial.costPerPurchaseUnit || 0) / r.rawMaterial.conversionFactor
                : 0;
            itemUnitCost += r.quantity * costPerDeduct;
          }
        } else if (oi.item && typeof oi.item.cost === 'number' && oi.item.cost > 0) {
          itemUnitCost = oi.item.cost;
        }
        itemUnitCost += oi.item.operatingCost;
        costs.push({ itemId: oi.itemId, qty: oi.qty, unitCost: itemUnitCost });
      }
      return netOrderCost(costs, order.returns);
    };

    const todayCOGS = todayOrders.reduce((sum, o) => sum + calculateOrderCOGS(o), 0);
    const monthlyCOGS = monthOrders.reduce((sum, o) => sum + calculateOrderCOGS(o), 0);

    // 7. Expenses: Restocks & Cash Transactions
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [todayRestock, monthlyRestock, allCashTransactions] = await Promise.all([
      prisma.restockLog.aggregate({ where: { createdAt: { gte: startOfToday } }, _sum: { amount: true } }),
      prisma.restockLog.aggregate({ where: { createdAt: { gte: startOfMonth } }, _sum: { amount: true } }),
      prisma.cashTransaction.findMany({
        take: 100,
        orderBy: { createdAt: 'desc' },
        include: {
          shift: {
            select: {
              openedAt: true,
              cashierName: true,
              user: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    let todayCashPayouts = 0;
    let monthlyCashPayouts = 0;

    for (const tx of allCashTransactions) {
      if (tx.type === 'PAYOUT') {
        const txOpDate = tx.shift?.openedAt || tx.createdAt;
        const txDayKey = getBusinessDateStr(txOpDate, false);
        const txMonthKey = getBusinessDateStr(txOpDate, true);

        const isTodayTx = txDayKey === todayStr || (activeShift && tx.shiftId === activeShift.id);
        const isMonthTx = txMonthKey === thisMonthStr || isTodayTx;

        if (isTodayTx) todayCashPayouts += tx.amount;
        if (isMonthTx) monthlyCashPayouts += tx.amount;
      }
    }

    const todayExpenses = (todayRestock._sum.amount || 0) + todayCashPayouts;
    const monthlyExpenses = (monthlyRestock._sum.amount || 0) + monthlyCashPayouts;

    // Real Net Profit = Sales - COGS - other expenses
    const todayNet = todaySales - todayCOGS - todayCashPayouts;
    const monthlyNet = monthlySales - monthlyCOGS - monthlyCashPayouts;

    // 8. Summarize Daily Sales & Monthly Sales by Shift Operating Date
    const summarizeOrdersByShiftDate = (monthly = false) => {
      const summaries = new Map<string, { period: string; total: number; orders: number }>();
      for (const order of completedOrders) {
        const opDate = getOrderOperatingDate(order);
        const period = getBusinessDateStr(opDate, monthly);
        const current = summaries.get(period) || { period, total: 0, orders: 0 };
        current.total += salesRevenue(order);
        current.orders += 1;
        summaries.set(period, current);
      }
      return [...summaries.values()].sort((a, b) => b.period.localeCompare(a.period));
    };

    // 9. Top Selling Items
    const summarizeTopItemsFromOrders = (ordersList: typeof completedOrders) => {
      const summary: { [key: string]: { name: string; qty: number; total: number } } = {};
      for (const ord of ordersList) {
        for (const oi of ord.items) {
          if (!summary[oi.itemId]) {
            summary[oi.itemId] = { name: oi.item.name, qty: 0, total: 0 };
          }
          summary[oi.itemId].qty += oi.qty;
          summary[oi.itemId].total += oi.totalPrice;
        }
      }
      return Object.values(summary)
        .filter((item) => item.qty > 0)
        .sort((a, b) => b.qty - a.qty || b.total - a.total);
    };

    const topSellingToday = summarizeTopItemsFromOrders(todayOrders);
    const topSellingMonth = summarizeTopItemsFromOrders(monthOrders);
    const topSellingAll = summarizeTopItemsFromOrders(completedOrders);

    // 10. Low Stock Alerts
    const rawMaterials = await prisma.rawMaterial.findMany({
      where: { isActive: true },
    });
    const lowStockAlerts = rawMaterials
      .filter((mat) => mat.stockQty < mat.minStockLevel)
      .map((mat) => ({
        id: mat.id,
        name: mat.name,
        stockQty: mat.stockQty,
        minStockLevel: mat.minStockLevel,
        deductUnit: mat.deductUnit,
      }));

    // 11. Recent Sales orders list
    const recentOrders = await prisma.salesOrder.findMany({
      take: 15,
      orderBy: { createdAt: 'desc' },
      include: {
        table: { select: { name: true } },
        customer: { select: { name: true, type: true } },
      },
    });

    // 12. Shift Summaries
    const shifts = await prisma.shift.findMany({
      orderBy: { openedAt: 'desc' },
      take: 30,
      include: {
        user: { select: { name: true } },
        orders: { select: { status: true, total: true, returnedAmount: true, paymentMethod: true, cashOutFee: true } },
      },
    });
    const shiftSummaries = shifts.map((shift) => {
      const shiftCompletedOrders = shift.orders.filter((order) => order.status === 'COMPLETED' || order.status === 'REFUNDED');
      return {
        id: shift.id,
        openedAt: shift.openedAt,
        closedAt: shift.closedAt,
        cashierName: shift.cashierName || shift.user.name,
        orderCount: shiftCompletedOrders.length,
        totalSales: shiftCompletedOrders.reduce((sum, order) => sum + salesRevenue(order), 0),
        cashSales: shiftCompletedOrders.filter((order) => order.paymentMethod === 'CASH').reduce((sum, order) => sum + salesRevenue(order), 0),
        visaSales: shiftCompletedOrders.filter((order) => order.paymentMethod === 'VISA').reduce((sum, order) => sum + salesRevenue(order), 0),
        instaPaySales: shiftCompletedOrders.filter((order) => order.paymentMethod === 'INSTAPAY').reduce((sum, order) => sum + salesRevenue(order), 0),
        vodafoneCashSales: shiftCompletedOrders.filter((order) => order.paymentMethod === 'VODAFONE_CASH').reduce((sum, order) => sum + salesRevenue(order), 0),
        expectedCash: shift.expectedCash,
        expectedInstaPay: shift.expectedInstaPay,
        expectedVisa: shift.expectedVisa,
        closedCash: shift.closedCash,
        closedInstaPay: shift.closedInstaPay,
        closedVisa: shift.closedVisa,
        varianceCash: shift.varianceCash,
        varianceInstaPay: shift.varianceInstaPay,
      };
    });

    return NextResponse.json({
      kpis: {
        todaySales: Number(todaySales.toFixed(2)),
        monthlySales: Number(monthlySales.toFixed(2)),
        todayOrdersCount,
        monthlyOrdersCount,
        todayAvgTicket,
        monthlyAvgTicket,
        todayDiscounts: Number(todayDiscounts.toFixed(2)),
        monthlyDiscounts: Number(monthlyDiscounts.toFixed(2)),
        todayReturnsCount,
        todayReturnsAmount: Number(todayReturnsAmount.toFixed(2)),
        monthlyReturnsAmount: Number(monthlyReturnsAmount.toFixed(2)),
        todayCOGS: Number(todayCOGS.toFixed(2)),
        monthlyCOGS: Number(monthlyCOGS.toFixed(2)),
        todayExpenses: Number(todayExpenses.toFixed(2)),
        monthlyExpenses: Number(monthlyExpenses.toFixed(2)),
        todayNet: Number(todayNet.toFixed(2)),
        monthlyNet: Number(monthlyNet.toFixed(2)),
        activeShiftUser: activeShift ? (activeShift.cashierName || activeShift.user.name) : 'لا توجد وردية مفتوحة',
        activeShiftExpected: activeShiftExpectedLive,
      },
      paymentBreakdown: paymentBreakdownToday,
      discountsBreakdown: Object.entries(discountsByReason).map(([reason, stats]) => ({
        reason,
        count: stats.count,
        totalAmount: Number(stats.totalAmount.toFixed(2)),
      })),
      returnsLog: allReturns,
      wastageLog: allWastage,
      topSellingItems: topSellingToday,
      topSellingItemsByPeriod: {
        today: topSellingToday,
        month: topSellingMonth,
        all: topSellingAll,
      },
      lowStockAlerts,
      recentOrders,
      dailySales: summarizeOrdersByShiftDate(false),
      monthlySalesHistory: summarizeOrdersByShiftDate(true),
      shiftSummaries,
      cashTransactions: allCashTransactions.map((tx) => ({
        id: tx.id,
        shiftId: tx.shiftId,
        type: tx.type,
        amount: tx.amount,
        reason: tx.reason,
        createdAt: tx.createdAt,
        cashierName: tx.shift?.cashierName || tx.shift?.user?.name || 'كاشير',
      })),
    });
  } catch (error) {
    console.error('GET admin analytics error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
