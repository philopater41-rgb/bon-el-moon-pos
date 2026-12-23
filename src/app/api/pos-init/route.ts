import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getBarcodes } from '@/lib/barcodes';
import { itemStockMarker } from '@/lib/item-stock';
import { recipeAvailability } from '@/lib/recipe-availability';

export async function GET() {
  try {
    // 1. Fetch categories with items
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const [categories, barcodeMap, modifiers, modifierRecipes, halls, customers, discountReasons, todayOrdersCount] = await Promise.all([
    prisma.category.findMany({
      where: {
        isActive: true,
        items: { some: { isActive: true } },
      },
      include: {
        items: {
          where: { isActive: true },
          orderBy: { name: 'asc' },
          include: { recipe: { include: { rawMaterial: true } } },
        },
      },
      orderBy: { name: 'asc' },
    }),
    getBarcodes(),
    prisma.modifier.findMany({ orderBy: { name: 'asc' } }),
    prisma.recipeModifier.findMany({ include: { rawMaterial: true } }),
    prisma.hall.findMany({ where: { name: { not: 'Terrace (Outdoor)' } }, include: { tables: { orderBy: { name: 'asc' } } }, orderBy: { name: 'asc' } }),
    prisma.customer.findMany({ orderBy: { name: 'asc' }, include: { itemPrices: { select: { itemId: true, price: true } } } }),
    prisma.discountReason.findMany({ orderBy: { reason: 'asc' } }),
    prisma.salesOrder.count({ where: { createdAt: { gte: startOfToday } } }),
    ]);
    const allItems = categories.flatMap(category => category.items);
    const legacyMaterials = await prisma.rawMaterial.findMany({ where: { isActive: true, purchaseUnit: 'kg', deductUnit: 'g', conversionFactor: 1000, name: { in: allItems.map(item => item.name) } } });
    const legacyWeight = (item: typeof allItems[number]) => item.recipe.length === 0 && allItems.filter(candidate => candidate.name === item.name).length === 1 ? legacyMaterials.filter(material => material.name === item.name) : [];
    const inventory = new Map<string, { id: string; name: string; quantity: number; unit: string }>();
    for (const material of [...allItems.flatMap(item => item.recipe.map(recipe => recipe.rawMaterial)), ...legacyMaterials, ...modifierRecipes.map(recipe => recipe.rawMaterial)]) inventory.set(material.id, { id: material.id, name: material.name.replace(/\s*\[product-stock:[^\]]+\]$/, ''), quantity: material.stockQty, unit: material.deductUnit });

    // خدمات ليست قائمة بيع عادية؛ تبقى آخر تبويب حتى مع إضافة أقسام جديدة.
    categories.sort((a, b) => {
      if (a.name === 'خدمات') return 1;
      if (b.name === 'خدمات') return -1;
      return a.name.localeCompare(b.name, 'ar');
    });
    for (const hall of halls) {
      hall.tables.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      );
    }

    return NextResponse.json({
      categories: categories.map(category => ({
        ...category,
        items: category.items.map(item => {
          const tracked = item.recipe.find(recipe => recipe.rawMaterial.name.endsWith(itemStockMarker(item.id)))?.rawMaterial;
          const ingredients = item.recipe.filter(recipe => !recipe.rawMaterial.name.endsWith(itemStockMarker(item.id)) && recipe.quantity > 0);
          const recipeOnly = item.stockMode !== 'PREPARED' && ingredients.length > 0;
          const allWeightIngredients = ingredients.length > 0 && ingredients.every(i => i.rawMaterial.deductUnit === 'g' || i.rawMaterial.deductUnit === 'kg');
          const totalIngredientGrams = allWeightIngredients
            ? ingredients.reduce((sum, i) => sum + (i.rawMaterial.deductUnit === 'kg' ? i.quantity * 1000 : i.quantity), 0)
            : 0;
          const inferredUnit = allWeightIngredients && Math.abs(totalIngredientGrams - 1000) < 0.01 ? 'kg' : 'unit';
          const unit = tracked?.deductUnit || inferredUnit;
          const available = recipeAvailability(ingredients, unit);
          const missingIngredients = [...new Set(ingredients.filter(ingredient => ingredient.rawMaterial.stockQty <= 0).map(ingredient => ingredient.rawMaterial.name))];
          const matches = legacyWeight(item);
          const legacy = matches.length === 1 ? matches[0] : null;
          const deductionRecipes = item.stockMode === 'PREPARED' ? item.recipe.filter(recipe => recipe.rawMaterial.name.endsWith(itemStockMarker(item.id))) : recipeOnly ? ingredients : item.recipe;
          const deductions = deductionRecipes.map(recipe => ({ materialId: recipe.rawMaterialId, quantity: recipe.quantity }));
          if (legacy) deductions.push({ materialId: legacy.id, quantity: 1000 });
          const stock = tracked
            ? { quantity: recipeOnly ? available : tracked.stockQty, recordedQuantity: tracked.stockQty, minimum: recipeOnly ? 0 : tracked.minStockLevel, unit, recipeOnly, ...(ingredients.length && missingIngredients.length ? { missingIngredients } : {}), ...(item.stockMode === 'PREPARED' && ingredients.length ? { preparableQuantity: available } : {}) }
            : legacy
              ? { quantity: legacy.stockQty / 1000, minimum: legacy.minStockLevel / 1000, unit: 'kg' }
              : ingredients.length
                ? { quantity: available, recordedQuantity: null, minimum: 0, unit, recipeOnly: true, ...(missingIngredients.length ? { missingIngredients } : {}) }
                : null;
          return { id: item.id, name: item.name, price: item.price, barcode: barcodeMap?.get(item.id) || null, tracksInventory: item.recipe.length > 0 || Boolean(legacy), deductions: item.stockMode === 'PREPARED' && !tracked ? undefined : deductions, stock };
        }),
      })),
      modifiers: modifiers.map(modifier => ({ ...modifier, deductions: modifierRecipes.filter(recipe => recipe.modifierId === modifier.id).map(recipe => ({ materialId: recipe.rawMaterialId, quantity: recipe.quantity })) })),
      inventory: [...inventory.values()],
      halls,
      customers,
      discountReasons,
      todayOrdersCount,
    });
  } catch (error) {
    console.error('POS init endpoint error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

