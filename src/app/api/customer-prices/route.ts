import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET(request: Request) {
  const customerId = new URL(request.url).searchParams.get('customerId');
  if (!customerId) return NextResponse.json({ error: 'العميل مطلوب' }, { status: 400 });
  try {
    const [prices, items] = await Promise.all([
      prisma.customerItemPrice.findMany({ where: { customerId }, include: { item: { select: { name: true } } } }),
      prisma.item.findMany({ where: { isActive: true }, select: { id: true, name: true, category: { select: { name: true } } }, orderBy: { name: 'asc' } }),
    ]);
    return NextResponse.json({ prices, items });
  } catch { return NextResponse.json({ error: 'تعذر تحميل أسعار العميل' }, { status: 500 }); }
}

export async function PUT(request: Request) {
  try {
    const { customerId, itemId, price } = await request.json();
    if (typeof customerId !== 'string' || !customerId || typeof itemId !== 'string' || !itemId || typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 100000000) return NextResponse.json({ error: 'بيانات السعر غير صالحة' }, { status: 400 });
    const result = await prisma.customerItemPrice.upsert({ where: { customerId_itemId: { customerId, itemId } }, create: { customerId, itemId, price }, update: { price } });
    return NextResponse.json({ price: result });
  } catch { return NextResponse.json({ error: 'تعذر حفظ السعر؛ تأكد من العميل والصنف' }, { status: 500 }); }
}

export async function DELETE(request: Request) {
  const params = new URL(request.url).searchParams;
  const customerId = params.get('customerId'), itemId = params.get('itemId');
  if (!customerId || !itemId) return NextResponse.json({ error: 'العميل والصنف مطلوبان' }, { status: 400 });
  try { await prisma.customerItemPrice.deleteMany({ where: { customerId, itemId } }); return NextResponse.json({ success: true }); }
  catch { return NextResponse.json({ error: 'تعذر حذف السعر' }, { status: 500 }); }
}
