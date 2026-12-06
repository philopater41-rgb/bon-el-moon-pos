import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'الصنف مطلوب' }, { status: 400 });
    const lines = await prisma.salesOrderItem.findMany({ where: { itemId: id, order: { status: { in: ['COMPLETED', 'REFUNDED'] } } }, orderBy: { order: { createdAt: 'desc' } }, include: { order: { select: { receiptNumber: true, createdAt: true, returnStatus: true, returnedAmount: true, customerName: true } }, modifiers: { include: { modifier: { select: { name: true } } } } } });
    return NextResponse.json({ lines });
  } catch (error) { console.error('Item sales error:', error); return NextResponse.json({ error: 'تعذر تحميل مبيعات الصنف' }, { status: 500 }); }
}
