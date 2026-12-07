import type { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { cairoDayStart, nextCalendarDay } from '@/lib/cairo-date';

// Search the full history on the server; only return one bounded page at a time.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const query = (params.get('q') || '').trim();
  const date = params.get('date') || '';
  const cursor = params.get('cursor') || '';
  if (query.length > 100 || cursor.length > 128) return NextResponse.json({ error: 'بيانات البحث غير صالحة' }, { status: 400 });
  const where: Prisma.SalesOrderWhereInput = { status: 'COMPLETED', returnStatus: { not: 'FULL' }, paymentMethod: { not: 'CASH_OUT' }, total: { gt: 0 } };
  if (date) {
    try { where.createdAt = { gte: cairoDayStart(date), lt: cairoDayStart(nextCalendarDay(date)) }; }
    catch { return NextResponse.json({ error: 'التاريخ غير صالح' }, { status: 400 }); }
  }
  if (query) {
    const variants = [...new Set([query, query.toUpperCase(), query.toLowerCase()])];
    where.OR = variants.flatMap(value => [
      { receiptNumber: { contains: value } },
      { customerName: { contains: value } },
      { customer: { name: { contains: value } } },
      { items: { some: { item: { name: { contains: value } } } } },
    ]);
  }
  try {
    const size = 20;
    const records = await prisma.salesOrder.findMany({
      where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: size + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { customer: { select: { name: true } }, returns: { include: { items: true } }, creditPayments: { select: { amountCents: true } }, items: { include: { item: { select: { name: true } }, modifiers: { include: { modifier: { select: { name: true } } } } } } },
    });
    const hasMore = records.length > size;
    const orders = records.slice(0, size);
    return NextResponse.json({ orders, nextCursor: hasMore ? orders.at(-1)?.id : null });
  } catch (error) {
    console.error('Returnable order search error:', error);
    return NextResponse.json({ error: 'تعذر تحميل الفواتير؛ تحقق من الاتصال وحاول مرة أخرى' }, { status: 500 });
  }
}
