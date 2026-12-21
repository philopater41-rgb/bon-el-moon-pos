import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { itemStockMarker, parseStock } from '@/lib/item-stock';

interface IncomingAdminAction {
  id: string;
  type: 'EXPENSE' | 'RESTOCK' | 'CREATE_ITEM';
  payload: Record<string, unknown>;
  createdAt?: string;
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const actions: IncomingAdminAction[] = Array.isArray(body?.actions) ? body.actions : [];
    if (!actions.length) {
      return NextResponse.json({ success: true, syncedIds: [], errors: [] });
    }

    const syncedIds: string[] = [];
    const errors: Array<{ id: string; message: string }> = [];

    for (const action of actions) {
      if (!action?.id || typeof action.id !== 'string' || !action.type || !action.payload) {
        errors.push({ id: String(action?.id || ''), message: 'بيانات العملية غير صالحة' });
        continue;
      }

      try {
        if (action.type === 'EXPENSE') {
          const amount = Number(action.payload.amount);
          const reason = typeof action.payload.reason === 'string' ? action.payload.reason.trim() : '';
          const shiftId = typeof action.payload.shiftId === 'string' ? action.payload.shiftId : undefined;
          if (!Number.isFinite(amount) || amount <= 0 || !reason) {
            throw new Error('مبلغ موجب وبيان المصروف مطلوبان');
          }

          await prisma.$transaction(async (tx) => {
            const existing = await tx.cashTransaction.findUnique({ where: { id: action.id } });
            if (existing) return;

            const activeShift =
              (shiftId ? await tx.shift.findFirst({ where: { id: shiftId, closedAt: null } }) : null) ||
              (await tx.shift.findFirst({ where: { closedAt: null }, orderBy: { openedAt: 'desc' } }));
            if (!activeShift) throw new Error('يلزم وجود وردية مفتوحة لمزامنة المصروف');

            await tx.cashTransaction.create({
              data: {
                id: action.id,
                shiftId: activeShift.id,
                type: 'PAYOUT',
                amount,
                reason,
                ...(action.createdAt && Number.isFinite(Date.parse(action.createdAt)) ? { createdAt: new Date(action.createdAt) } : {}),
              },
            });
          });
          syncedIds.push(action.id);
        } else if (action.type === 'RESTOCK') {
          const rawMaterialId = typeof action.payload.rawMaterialId === 'string' ? action.payload.rawMaterialId : '';
          const deductDelta = Number(action.payload.deductDelta);
          const amount = Number(action.payload.amount || 0);
          if (!rawMaterialId || !Number.isFinite(deductDelta) || deductDelta <= 0) {
            throw new Error('بيانات زيادة المخزون غير صالحة');
          }

          await prisma.$transaction(async (tx) => {
            const existing = await tx.restockLog.findUnique({ where: { id: action.id } });
            if (existing) return;

            const material = await tx.rawMaterial.findUnique({ where: { id: rawMaterialId } });
            if (!material) throw new Error('الخامة غير موجودة في قاعدة البيانات');

            const purchaseQty = material.conversionFactor > 0 ? deductDelta / material.conversionFactor : deductDelta;
            await tx.rawMaterial.update({
              where: { id: rawMaterialId },
              data: { stockQty: { increment: deductDelta } },
            });
            await tx.restockLog.create({
              data: {
                id: action.id,
                rawMaterialId,
                quantity: purchaseQty,
                amount: Number.isFinite(amount) && amount >= 0 ? amount : 0,
              },
            });
          });
          syncedIds.push(action.id);
        } else if (action.type === 'CREATE_ITEM') {
          const p = action.payload;
          const itemName = typeof p.name === 'string' ? p.name.trim() : '';
          const categoryName = typeof p.categoryName === 'string' ? p.categoryName.trim() : '';
          const price = Number(p.price);
          const cost = Number(p.cost || 0);
          const operatingCost = Number(p.operatingCost || 0);
          const barcode = typeof p.barcode === 'string' ? p.barcode.trim() : '';
          const recipe = Array.isArray(p.recipe) ? p.recipe : [];
          const stockInput = p.stock ? parseStock(p.stock) : null;

          if (!itemName || !categoryName || !Number.isFinite(price) || price < 0) {
            throw new Error('اسم الصنف والقسم والسعر مطلوبون');
          }

          await prisma.$transaction(async (tx) => {
            const existingById = await tx.item.findUnique({ where: { id: action.id } });
            if (existingById) return;

            const category = await tx.category.upsert({
              where: { name: categoryName },
              update: { isActive: true },
              create: { name: categoryName, isActive: true },
            });

            const duplicate = await tx.item.findFirst({
              where: { name: itemName, categoryId: category.id, isActive: true },
            });
            if (duplicate) return;

            if (barcode) {
              const existingBarcode = await tx.itemBarcode.findUnique({ where: { barcode } });
              if (existingBarcode) throw new Error('الباركود مستخدم لصنف آخر بالفعل');
            }

            const item = await tx.item.create({
              data: {
                id: action.id,
                name: itemName,
                price,
                cost: Number.isFinite(cost) ? cost : 0,
                operatingCost: Number.isFinite(operatingCost) && operatingCost >= 0 ? operatingCost : 0,
                categoryId: category.id,
                isActive: true,
              },
            });

            if (barcode) {
              await tx.itemBarcode.create({ data: { itemId: item.id, barcode } });
            }

            if (stockInput) {
              const material = await tx.rawMaterial.create({
                data: {
                  name: `${itemName} ${itemStockMarker(item.id)}`,
                  stockQty: stockInput.quantity,
                  minStockLevel: stockInput.minimum,
                  purchaseUnit: stockInput.unit,
                  deductUnit: stockInput.unit,
                  conversionFactor: 1,
                  costPerPurchaseUnit: Number.isFinite(cost) ? cost : 0,
                },
              });
              await tx.recipe.create({ data: { itemId: item.id, rawMaterialId: material.id, quantity: 1 } });
            }

            for (const ing of recipe) {
              const rawMaterialId = typeof ing?.rawMaterialId === 'string' ? ing.rawMaterialId : '';
              const qty = Number(ing?.quantity);
              if (!rawMaterialId || !Number.isFinite(qty) || qty <= 0) continue;
              const mat = await tx.rawMaterial.findUnique({ where: { id: rawMaterialId } });
              if (mat) {
                await tx.recipe.create({ data: { itemId: item.id, rawMaterialId, quantity: qty } });
              }
            }
          });
          syncedIds.push(action.id);
        } else {
          errors.push({ id: action.id, message: `نوع عملية غير مدعوم: ${action.type}` });
        }
      } catch (err) {
        errors.push({ id: action.id, message: err instanceof Error ? err.message : 'تعذرت مزامنة العملية' });
      }
    }

    return NextResponse.json({ success: true, syncedIds, errors });
  } catch (error) {
    console.error('POST admin-sync error:', error);
    return NextResponse.json({ error: 'تعذر معالجة مزامنة الإدارة' }, { status: 500 });
  }
}
