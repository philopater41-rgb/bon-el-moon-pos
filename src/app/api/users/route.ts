import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/db';

const hashPassword = (password: string) => crypto.createHash('sha256').update(password).digest('hex');

const publicUserSelect = {
  id: true,
  username: true,
  name: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
};

export async function GET() {
  try {
    const users = await prisma.user.findMany({
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
      select: publicUserSelect,
    });
    return NextResponse.json({ users });
  } catch (error) {
    console.error('GET users error:', error);
    return NextResponse.json({ error: 'تعذر تحميل المستخدمين' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const username = typeof body?.username === 'string' ? body.username.trim().toLowerCase() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    const role = body?.role === 'ADMIN' ? 'ADMIN' : body?.role === 'CASHIER' ? 'CASHIER' : '';

    if (!username || username.length < 2) {
      return NextResponse.json({ error: 'اسم المستخدم مطلوب (حرفان على الأقل)' }, { status: 400 });
    }
    if (!name) {
      return NextResponse.json({ error: 'الاسم الكامل مطلوب' }, { status: 400 });
    }
    if (!password || password.length < 4) {
      return NextResponse.json({ error: 'كلمة المرور يجب أن تكون 4 أحرف/أرقام على الأقل' }, { status: 400 });
    }
    if (!role) {
      return NextResponse.json({ error: 'الصلاحية يجب أن تكون ADMIN أو CASHIER' }, { status: 400 });
    }

    const existing = await prisma.user.findUnique({ where: { username }, select: { id: true } });
    if (existing) {
      return NextResponse.json({ error: 'اسم المستخدم مستخدم بالفعل' }, { status: 409 });
    }

    const user = await prisma.user.create({
      data: {
        username,
        name,
        password: hashPassword(password),
        role,
        isActive: true,
      },
      select: publicUserSelect,
    });
    return NextResponse.json({ user }, { status: 201 });
  } catch (error) {
    console.error('POST users error:', error);
    return NextResponse.json({ error: 'تعذر إنشاء المستخدم' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const id = typeof body?.id === 'string' ? body.id : '';
    if (!id) {
      return NextResponse.json({ error: 'معرف المستخدم مطلوب' }, { status: 400 });
    }

    const existing = await prisma.user.findUnique({ where: { id }, select: publicUserSelect });
    if (!existing) {
      return NextResponse.json({ error: 'المستخدم غير موجود' }, { status: 404 });
    }

    const data: {
      name?: string;
      role?: string;
      isActive?: boolean;
      password?: string;
    } = {};

    if (typeof body.name === 'string' && body.name.trim()) data.name = body.name.trim();
    if (body.role === 'ADMIN' || body.role === 'CASHIER') data.role = body.role;
    if (typeof body.isActive === 'boolean') data.isActive = body.isActive;
    if (typeof body.password === 'string' && body.password.trim()) {
      if (body.password.length < 4) {
        return NextResponse.json({ error: 'كلمة المرور يجب أن تكون 4 أحرف/أرقام على الأقل' }, { status: 400 });
      }
      data.password = hashPassword(body.password);
    }

    // Prevent disabling or demoting the last active ADMIN
    const removingAdminPrivilege =
      existing.role === 'ADMIN' &&
      existing.isActive &&
      ((data.role && data.role !== 'ADMIN') || data.isActive === false);
    if (removingAdminPrivilege) {
      const otherAdmins = await prisma.user.count({
        where: { role: 'ADMIN', isActive: true, NOT: { id } },
      });
      if (otherAdmins === 0) {
        return NextResponse.json({ error: 'لا يمكن إيقاف أو تخفيض آخر حساب مدير (ADMIN) نشط' }, { status: 400 });
      }
    }

    const user = await prisma.user.update({
      where: { id },
      data,
      select: publicUserSelect,
    });
    return NextResponse.json({ user });
  } catch (error) {
    console.error('PATCH users error:', error);
    return NextResponse.json({ error: 'تعذر تحديث بيانات المستخدم' }, { status: 500 });
  }
}
