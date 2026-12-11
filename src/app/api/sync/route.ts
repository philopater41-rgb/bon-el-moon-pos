import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { itemStockMarker } from '@/lib/item-stock';
import { findLegacyWeight } from '@/lib/legacy-weight';

interface SyncOrderItemModifier {
  modifierId: string;
  unitPriceImpact: number;
}

interface SyncOrderItem {
  id: string;
  itemId: string;
  qty: number;
  unitPrice: number;
  totalPrice: number;
  customerPriceFixed?: boolean;
  invoiceDiscountRate?: number | null;
  itemDiscountRate?: number;
  offlineStockSnapshot?: Array<{ materialId: string; quantity: number }>;
  comment?: string | null;
  modifiers?: SyncOrderItemModifier[];
}

interface SyncOrder {
  id: string;
  receiptNumber?: string;
  shiftId: string;
  offlineShift?: { userId: string; cashierName: string; floatCash: number; openedAt: string };
  tableId?: string | null;
  customerId?: string | null;
  customerName?: string | null;
  orderType: string; // "DINE_IN" | "TAKEAWAY"
  paymentMethod: string; // "CASH" | "VISA" | "INSTAPAY" | "VODAFONE_CASH" | "CASH_OUT"
  initialPayment?: { amountCents: number; paymentMethod: string };
  cashOutAmount?: number;
  cashOutFee?: number;
  status: string; // "COMPLETED" | "CANCELLED" | "REFUNDED"
  subtotal: number;
  discount: number;
  discountReason?: string | null;
  tax: number;
  total: number;
  returnStatus?: string;
  returnedAmount?: number;
  returnReason?: string | null;
  createdAt: string;
  items: SyncOrderItem[];
}

export async function POST(request: Request) {
  try {
    const { orders } = (await request.json()) as { orders: SyncOrder[] };

    if (!orders || !Array.isArray(orders)) {
      return NextResponse.json({ error: 'Invalid orders array' }, { status: 400 });
    }

    const validPaymentMethods = ['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH', 'CASH_OUT', 'DEFERRED'];

    const syncedIds: string[] = [];
    const errors: { orderId: string; message: string }[] = [];

    for (const order of orders) {
      try {
        if (!validPaymentMethods.includes(order.paymentMethod)) throw new Error('طريقة الدفع غير صالحة');
        if (order.initialPayment) {
          const payment = order.initialPayment;
          if (order.paymentMethod !== 'DEFERRED' || order.status !== 'COMPLETED' || !Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0 || !Number.isFinite(order.total) || payment.amountCents >= Math.round(order.total * 100) || !['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'].includes(payment.paymentMethod)) throw new Error('مبلغ الدفعة الأولى أو طريقة الدفع غير صالحة');
        }
        if (order.paymentMethod === 'DEFERRED') {
          if (!order.customerId) throw new Error('البيع الآجل يتطلب عميلًا مسجلًا');
          try { await prisma.creditPayment.findFirst({ select: { id: true } }); } catch { throw new Error('الآجل غير متاح؛ يلزم تجهيز قاعدة البيانات'); }
        }
        const paymentMethod = order.paymentMethod;
        if (!Array.isArray(order.items) || (order.items.length === 0 && order.paymentMethod !== 'CASH_OUT')) throw new Error('الطلب لا يحتوي على أصناف');

        // 1. Check if order already exists in the database
        const existing = await prisma.salesOrder.findUnique({
          where: { id: order.id },
        });

        if (existing) {
          if (order.initialPayment) {
            const payment = await prisma.creditPayment.findUnique({ where: { id: `initial:${order.id}` } });
            if (!payment || payment.orderId !== order.id || payment.amountCents !== order.initialPayment.amountCents || payment.paymentMethod !== order.initialPayment.paymentMethod || existing.paymentMethod !== 'DEFERRED') throw new Error('بيانات الدفعة لا تطابق الفاتورة المحفوظة؛ راجعها');
          }
          syncedIds.push(order.id);
          continue; // Already synced
        }

        // 2. Wrap order insertion and stock deduction in a Prisma transaction
        await prisma.$transaction(async (tx) => {
          // Resolve any duplicate receipt number collision safely
          let finalReceiptNumber = order.receiptNumber;
          if (finalReceiptNumber) {
            const existingReceipt = await tx.salesOrder.findUnique({
              where: { receiptNumber: finalReceiptNumber },
            });
            if (existingReceipt && existingReceipt.id !== order.id) {
              finalReceiptNumber = `${finalReceiptNumber}-${order.id.slice(0, 4).toUpperCase()}`;
            }
          }

          // 2a. Validate and sanitize foreign keys to prevent P2003 constraints
          let finalShiftId = order.shiftId;
          if (order.paymentMethod === 'DEFERRED') {
            const locked = await tx.shift.updateMany({ where: { id: finalShiftId, closedAt: null }, data: { floatCash: { increment: 0 } } });
            if (!locked.count) throw new Error('يلزم وردية مفتوحة لتسجيل الآجل');
          }
          const shiftExists = await tx.shift.findUnique({ where: { id: finalShiftId } });
          if (!shiftExists) {
            if (order.offlineShift) {
              const shift = order.offlineShift;
              if (!finalShiftId.startsWith('offline-shift-') || !shift.cashierName?.trim() || !Number.isFinite(shift.floatCash) || shift.floatCash < 0 || !Number.isFinite(Date.parse(shift.openedAt))) throw new Error('بيانات الوردية الأوفلاين غير صالحة؛ يلزم مراجعتها');
              const active = await tx.shift.findFirst({ where: { closedAt: null } });
              if (active) throw new Error('توجد وردية أخرى مفتوحة؛ راجع الوردية الأوفلاين قبل المزامنة');
              const user = await tx.user.findUnique({ where: { id: shift.userId } }) || (shift.userId === 'offline-cashier' ? await tx.user.findFirst({ where: { role: 'CASHIER', isActive: true } }) : null) || (shift.userId === 'offline-admin' ? await tx.user.findFirst({ where: { role: 'ADMIN', isActive: true } }) : null);
              if (!user) throw new Error('مستخدم الوردية الأوفلاين غير موجود؛ يلزم مراجعتها');
              await tx.shift.create({ data: { id: finalShiftId, userId: user.id, cashierName: shift.cashierName.trim(), openedAt: new Date(shift.openedAt), floatCash: shift.floatCash } });
            } else {
            // Find existing open shift in DB
            const activeDbShift = await tx.shift.findFirst({
              where: { closedAt: null },
              orderBy: { openedAt: 'desc' },
            });
            if (activeDbShift) {
              finalShiftId = activeDbShift.id;
            } else {
              // Create offline shift automatically in database so orders are never lost
              const defaultUser = await tx.user.findFirst();
              if (defaultUser) {
                const newShift = await tx.shift.create({
                  data: {
                    id: finalShiftId,
                    userId: defaultUser.id,
                    cashierName: order.customerName ? undefined : 'كاشير (أوفلاين)',
                    openedAt: new Date(order.createdAt),
                    floatCash: 0,
                  },
                });
                finalShiftId = newShift.id;
              } else {
                throw new Error('الوردية غير موجودة؛ لم تتم مزامنة الطلب');
              }
            }
            }
          }

          const finalTableId = order.tableId || null;
          if (finalTableId) {
            const tableExists = await tx.table.findUnique({ where: { id: finalTableId } });
            if (!tableExists) throw new Error('الطاولة غير موجودة');
          }

          const finalCustomerId = order.customerId || null;
          if (finalCustomerId) {
            const customerExists = await tx.customer.findUnique({ where: { id: finalCustomerId } });
            if (!customerExists) throw new Error('العميل غير موجود');
          }

          // 2b. Sanitize items and modifiers
          const itemIds = [...new Set(order.items.map(item => item.itemId))];
          const modifierIds = [...new Set(order.items.flatMap(item => (item.modifiers || []).map(mod => mod.modifierId)))];
          const [itemRecords, modifierRecords, modifierRecipes] = await Promise.all([
            tx.item.findMany({ where: { id: { in: itemIds } }, include: { recipe: { include: { rawMaterial: true } } } }),
            tx.modifier.findMany({ where: { id: { in: modifierIds } }, select: { id: true } }),
            tx.recipeModifier.findMany({ where: { modifierId: { in: modifierIds } } }),
          ]);
          const itemsById = new Map(itemRecords.map(item => [item.id, item]));
          const validModifierIds = new Set(modifierRecords.map(modifier => modifier.id));
          const legacyByItem = new Map<string, Awaited<ReturnType<typeof findLegacyWeight>>>();
          for (const item of itemRecords) {
            if (!item.recipe.length) legacyByItem.set(item.id, await findLegacyWeight(tx, item.id));
          }
          const sanitizedItems = [];
          for (const item of order.items || []) {
            const validItemId = item.itemId;
            const itemExists = itemsById.get(validItemId);
            if (!itemExists) throw new Error('صنف الطلب غير موجود');
            const tracked = itemExists.recipe.find(recipe => recipe.rawMaterial.name.endsWith(itemStockMarker(validItemId)));
            const weighted = (tracked && ['kg', 'g'].includes(tracked.rawMaterial.deductUnit)) || Boolean(legacyByItem.get(validItemId));
            if (!Number.isFinite(item.qty) || item.qty <= 0 || (!weighted && !Number.isInteger(item.qty)) || (weighted && Math.abs(item.qty * 1000 - Math.round(item.qty * 1000)) > 1e-7)) throw new Error('كمية الصنف غير صالحة');
            if (item.invoiceDiscountRate !== undefined && item.invoiceDiscountRate !== null && (!Number.isFinite(item.invoiceDiscountRate) || item.invoiceDiscountRate < 0 || item.invoiceDiscountRate > 100)) throw new Error('نسبة خصم الفاتورة غير صالحة');
            if (item.itemDiscountRate !== undefined && (!Number.isFinite(item.itemDiscountRate) || item.itemDiscountRate < 0 || item.itemDiscountRate > 100)) throw new Error('نسبة خصم الصنف غير صالحة');

            const validModifiers = [];
            for (const mod of item.modifiers || []) {
              const modExists = validModifierIds.has(mod.modifierId);
              if (!modExists) throw new Error('إضافة الصنف غير موجودة');
              if (modExists) {
                validModifiers.push({
                  modifierId: mod.modifierId,
                  unitPriceImpact: mod.unitPriceImpact,
                });
              }
            }

            const ingredientLines = itemExists.recipe.filter(recipe => itemExists.stockMode === 'PREPARED' ? recipe.rawMaterial.name.endsWith(itemStockMarker(item.itemId)) : (!tracked || !itemExists.recipe.some(r => !r.rawMaterial.name.endsWith(itemStockMarker(item.itemId)) && r.quantity > 0) || !recipe.rawMaterial.name.endsWith(itemStockMarker(item.itemId))));
            if (itemExists.stockMode === 'PREPARED' && !tracked) throw new Error('رصيد الصنف المحضر غير متاح');
            const snapshot: Array<{ materialId: string; quantity: number }> = ingredientLines.map(r => ({ materialId: r.rawMaterialId, quantity: r.quantity * item.qty }));
            const legacy = legacyByItem.get(item.itemId);
            if (legacy) snapshot.push({ materialId: legacy.id, quantity: item.qty * 1000 });
            for (const mod of item.modifiers || []) for (const ing of modifierRecipes.filter(r => r.modifierId === mod.modifierId)) snapshot.push({ materialId: ing.rawMaterialId, quantity: ing.quantity * item.qty });
            if (snapshot.some(m => !Number.isFinite(m.quantity) || m.quantity < 0)) throw new Error('مقادير مخزون الصنف غير صالحة');
            if (item.offlineStockSnapshot) {
              const summarize = (rows: Array<{ materialId: string; quantity: number }>) => {
                const totals = new Map<string, number>();
                for (const row of rows) {
                  if (typeof row.materialId !== 'string' || !Number.isFinite(row.quantity) || row.quantity < 0) throw new Error('بيانات وصفة الفاتورة غير صالحة');
                  totals.set(row.materialId, (totals.get(row.materialId) || 0) + row.quantity);
                }
                return [...totals].sort(([a], [b]) => a.localeCompare(b));
              };
              const saved = summarize(item.offlineStockSnapshot), current = summarize(snapshot);
              if (saved.length !== current.length || saved.some(([id, qty], index) => id !== current[index][0] || Math.abs(qty - current[index][1]) > 1e-7)) throw new Error(`تغيرت وصفة الصنف ${itemExists.name} بعد البيع دون اتصال؛ يلزم مراجعة الفاتورة قبل المزامنة`);
            }
            sanitizedItems.push({
              id: item.id,
              itemId: validItemId,
              qty: item.qty,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
              customerPriceFixed: item.customerPriceFixed === true,
              invoiceDiscountRate: item.invoiceDiscountRate ?? null,
              itemDiscountRate: item.itemDiscountRate ?? 0,
              stockSnapshot: snapshot,
              recipeOnlyAtSale: itemExists.stockMode !== 'PREPARED' && itemExists.recipe.some(recipe => !recipe.rawMaterial.name.endsWith(itemStockMarker(item.itemId)) && recipe.quantity > 0),
              comment: item.comment?.trim() || null,
              modifiers: {
                create: validModifiers,
              },
            });
          }

          // Create the sales order
          await tx.salesOrder.create({
            data: {
              id: order.id,
              receiptNumber: finalReceiptNumber,
              shiftId: finalShiftId,
              tableId: finalTableId,
              customerId: finalCustomerId,
              customerName: order.customerName || null,
              orderType: order.orderType,
              paymentMethod,
              cashOutAmount: order.cashOutAmount || 0,
              cashOutFee: order.cashOutFee || 0,
              status: order.status,
              subtotal: order.subtotal,
              discount: order.discount,
              discountReason: order.discountReason || null,
              tax: order.tax,
              total: order.total,
              returnStatus: order.returnStatus || 'NONE',
              returnedAmount: order.returnedAmount || 0,
              returnReason: order.returnReason || null,
              createdAt: new Date(order.createdAt),
              items: {
                create: sanitizedItems,
              },
            },
          });

          if (order.initialPayment) await tx.creditPayment.create({ data: { id: `initial:${order.id}`, orderId: order.id, shiftId: finalShiftId, amountCents: order.initialPayment.amountCents, paymentMethod: order.initialPayment.paymentMethod, kind: 'PAYMENT' } });

          // Only perform inventory deduction if order is COMPLETED
          if (order.status === 'COMPLETED') {
            const deductions = new Map<string, number>();
            const addDeduction = (id: string, quantity: number) => deductions.set(id, (deductions.get(id) || 0) + quantity);
            for (const item of sanitizedItems) for (const movement of item.stockSnapshot) addDeduction(movement.materialId, movement.quantity);
            // Atomic conditional updates keep concurrent orders from overselling.
            for (const [id, quantity] of [...deductions].sort(([a], [b]) => a.localeCompare(b))) {
              const changed = await tx.rawMaterial.updateMany({ where: { id, stockQty: { gte: quantity } }, data: { stockQty: { decrement: quantity } } });
              if (!changed.count) {
                const material = await tx.rawMaterial.findUniqueOrThrow({ where: { id } });
                throw new Error(`المخزون غير كافٍ للصنف أو الخامة: ${material.name.replace(/\s*\[product-stock:[^\]]+\]$/, '')}؛ المتاح ${material.stockQty} ${material.deductUnit}`);
              }
            }
          }

          // Update Table status to VACANT if it was Dine-In and completed
          if (order.orderType === 'DINE_IN' && finalTableId && order.status === 'COMPLETED') {
            await tx.table.update({
              where: { id: finalTableId },
              data: { status: 'VACANT' },
            });
          }
        });

        syncedIds.push(order.id);
      } catch (caught: unknown) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
        console.error(`Error syncing order ${order.id}:`, err);
        errors.push({ orderId: order.id, message: err.message || 'Sync transaction failed' });
      }
    }

    return NextResponse.json({
      success: true,
      syncedIds,
      errors,
    });
  } catch (error) {
    console.error('Batch sync endpoint error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
