'use client';

import { useCallback, useEffect, useState } from 'react';
import { UserPlus, Shield, CheckCircle2, XCircle, KeyRound, RefreshCw } from 'lucide-react';
import { NeonSpinner } from '@/components/NeonSpinner';

interface ManagedUser {
  id: string;
  username: string;
  name: string;
  role: 'ADMIN' | 'CASHIER';
  isActive: boolean;
  createdAt: string;
}

export function UsersSettingsTab({
  onAlert,
}: {
  onAlert: (type: 'success' | 'error', text: string) => void;
}) {
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [newName, setNewName] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<'CASHIER' | 'ADMIN'>('CASHIER');

  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState('');

  const fetchUsers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/users', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تحميل المستخدمين');
      setUsers(data.users || []);
    } catch (err) {
      onAlert('error', err instanceof Error ? err.message : 'تعذر تحميل المستخدمين');
    } finally {
      setLoading(false);
    }
  }, [onAlert]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) void fetchUsers(); });
    return () => { cancelled = true; };
  }, [fetchUsers]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newName.trim(),
          username: newUsername.trim().toLowerCase(),
          password: newPassword,
          role: newRole,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر إنشاء المستخدم');
      onAlert('success', `تم إنشاء حساب "${data.user.name}" بنجاح`);
      setNewName('');
      setNewUsername('');
      setNewPassword('');
      setNewRole('CASHIER');
      await fetchUsers();
    } catch (err) {
      onAlert('error', err instanceof Error ? err.message : 'تعذر إنشاء المستخدم');
    } finally {
      setSaving(false);
    }
  };

  const handleUpdate = async (id: string, patch: { role?: 'ADMIN' | 'CASHIER'; isActive?: boolean; password?: string }) => {
    setSaving(true);
    try {
      const res = await fetch('/api/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...patch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'تعذر تحديث المستخدم');
      onAlert('success', 'تم تحديث بيانات الحساب بنجاح');
      setResetUserId(null);
      setResetPassword('');
      await fetchUsers();
    } catch (err) {
      onAlert('error', err instanceof Error ? err.message : 'تعذر تحديث المستخدم');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="glass-panel p-5 rounded-2xl border border-white/10 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <UserPlus className="w-5 h-5 text-cyan-400" />
            <div>
              <h3 className="text-sm font-bold text-white">إضافة مستخدم جديد (مدير أو كاشير)</h3>
              <p className="text-xs text-gray-400">
                المدير (ADMIN) يدخل الإدارة والكاشير — الكاشير (CASHIER) يعمل على شاشة الكاشير فقط.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void fetchUsers()}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10"
            title="تحديث القائمة"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleCreate} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <div>
            <label className="block text-[11px] text-gray-400 mb-1">الاسم الكامل</label>
            <input
              required
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="مثال: أحمد علي"
              className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-xs text-white"
            />
          </div>
          <div>
            <label className="block text-[11px] text-gray-400 mb-1">اسم المستخدم (للدخول)</label>
            <input
              required
              type="text"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="مثال: ahmed"
              dir="ltr"
              className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-xs text-white text-left font-mono"
            />
          </div>
          <div>
            <label className="block text-[11px] text-gray-400 mb-1">كلمة المرور</label>
            <input
              required
              minLength={4}
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="4 أحرف على الأقل"
              dir="ltr"
              className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-xs text-white text-left font-mono"
            />
          </div>
          <div>
            <label className="block text-[11px] text-gray-400 mb-1">الصلاحية</label>
            <select
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as 'CASHIER' | 'ADMIN')}
              className="w-full rounded-xl bg-slate-900 border border-white/10 px-3 py-2 text-xs text-white"
            >
              <option value="CASHIER">كاشير (CASHIER)</option>
              <option value="ADMIN">مدير (ADMIN)</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs px-4 py-2.5 disabled:opacity-50"
          >
            {saving ? 'جاري الحفظ...' : '+ إضافة الحساب'}
          </button>
        </form>
      </div>

      <div className="glass-panel p-5 rounded-2xl border border-white/10 space-y-3">
        <h3 className="text-sm font-bold text-white flex items-center gap-2">
          <Shield className="w-4 h-4 text-cyan-400" />
          <span>الحسابات المسجلة ({users.length})</span>
        </h3>

        {loading ? (
          <NeonSpinner label="جاري تحميل المستخدمين..." />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-white/10">
            <table className="w-full text-right text-xs">
              <thead className="bg-slate-900/80 text-gray-400 border-b border-white/10">
                <tr>
                  <th className="p-3">الاسم</th>
                  <th className="p-3">اسم المستخدم</th>
                  <th className="p-3">الصلاحية</th>
                  <th className="p-3">الحالة</th>
                  <th className="p-3 text-center">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-white/5">
                    <td className="p-3 font-bold text-white">{u.name}</td>
                    <td className="p-3 font-mono text-gray-300" dir="ltr">{u.username}</td>
                    <td className="p-3">
                      <select
                        value={u.role}
                        disabled={saving}
                        onChange={(e) => void handleUpdate(u.id, { role: e.target.value as 'ADMIN' | 'CASHIER' })}
                        className="rounded-lg bg-slate-900 border border-white/10 px-2 py-1 text-xs text-white"
                      >
                        <option value="ADMIN">مدير (ADMIN)</option>
                        <option value="CASHIER">كاشير (CASHIER)</option>
                      </select>
                    </td>
                    <td className="p-3">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          u.isActive ? 'bg-emerald-500/15 text-emerald-400' : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {u.isActive ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                        {u.isActive ? 'نشط' : 'موقوف'}
                      </span>
                    </td>
                    <td className="p-3 text-center">
                      <div className="inline-flex flex-wrap items-center justify-center gap-2">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleUpdate(u.id, { isActive: !u.isActive })}
                          className="rounded-lg border border-white/10 px-2.5 py-1 text-[11px] hover:bg-white/10"
                        >
                          {u.isActive ? 'إيقاف' : 'تفعيل'}
                        </button>
                        {resetUserId === u.id ? (
                          <div className="inline-flex items-center gap-1">
                            <input
                              type="password"
                              dir="ltr"
                              value={resetPassword}
                              onChange={(e) => setResetPassword(e.target.value)}
                              placeholder="كلمة مرور جديدة"
                              className="w-28 rounded-lg bg-slate-900 border border-white/10 px-2 py-1 text-[11px] text-white"
                            />
                            <button
                              type="button"
                              disabled={saving || resetPassword.length < 4}
                              onClick={() => void handleUpdate(u.id, { password: resetPassword })}
                              className="rounded-lg bg-amber-600 px-2 py-1 text-[11px] font-bold text-white disabled:opacity-40"
                            >
                              حفظ
                            </button>
                            <button
                              type="button"
                              onClick={() => { setResetUserId(null); setResetPassword(''); }}
                              className="rounded-lg px-2 py-1 text-[11px] text-gray-400"
                            >
                              إلغاء
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setResetUserId(u.id); setResetPassword(''); }}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>تغيير الباسورد</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
