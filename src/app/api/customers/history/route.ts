import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'العميل مطلوب' }, { status: 400 });
    const orders = await prisma.salesOrder.findMany({
      where: { customerId: id, status: { in: ['COMPLETED', 'REFUNDED'] } }, orderBy: { createdAt: 'desc' },
      include: { items: { include: { item: { select: { name: true } }, modifiers: { include: { modifier: { select: { name: true } } } } } }, returns: { include: { items: { include: { item: { select: { name: true } } } } } }, shift: { select: { cashierName: true, user: { select: { name: true } } } }, table: { select: { name: true } }, customer: { select: { name: true, phone: true } } },
    });
    return NextResponse.json({ orders });
  } catch (error) { console.error('Customer history error:', error); return NextResponse.json({ error: 'تعذر تحميل مسحوبات العميل' }, { status: 500 }); }
}
