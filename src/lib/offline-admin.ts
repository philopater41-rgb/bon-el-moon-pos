import { offlineDB, type AdminActionType, type PendingAdminAction } from '@/lib/dexie';

export function isOfflineNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  return false;
}

export async function saveAdminCache(key: string, data: unknown): Promise<void> {
  try {
    await offlineDB.adminCache.put({ key, data, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.warn('Failed to save admin cache:', key, err);
  }
}

export async function loadAdminCache<T>(key: string): Promise<{ data: T; updatedAt: string } | null> {
  try {
    const entry = await offlineDB.adminCache.get(key);
    if (!entry) return null;
    return { data: entry.data as T, updatedAt: entry.updatedAt };
  } catch (err) {
    console.warn('Failed to load admin cache:', key, err);
    return null;
  }
}

export async function enqueueAdminAction(input: {
  id?: string;
  type: AdminActionType;
  label: string;
  payload: Record<string, unknown>;
}): Promise<PendingAdminAction> {
  const action: PendingAdminAction = {
    id: input.id || crypto.randomUUID(),
    type: input.type,
    label: input.label,
    payload: input.payload,
    createdAt: new Date().toISOString(),
    syncStatus: 'PENDING',
  };
  await offlineDB.pendingAdminActions.put(action);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('bon-admin-queue-changed'));
  return action;
}

export async function countPendingAdminActions(): Promise<number> {
  try {
    return await offlineDB.pendingAdminActions.where('syncStatus').equals('PENDING').count();
  } catch {
    return 0;
  }
}

let adminSyncInFlight = false;

export async function syncPendingAdminActions(): Promise<{ synced: number; error: string }> {
  if (adminSyncInFlight || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    return { synced: 0, error: '' };
  }
  adminSyncInFlight = true;
  let synced = 0;
  let lastError = '';

  try {
    const pending = await offlineDB.pendingAdminActions.where('syncStatus').equals('PENDING').toArray();
    if (pending.length === 0) return { synced: 0, error: '' };

    pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    for (const action of pending) {
      try {
        const res = await fetch('/api/admin-sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ actions: [action] }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && Array.isArray(data.syncedIds) && data.syncedIds.includes(action.id)) {
          await offlineDB.pendingAdminActions.update(action.id, { syncStatus: 'SYNCED', lastError: undefined });
          synced += 1;
        } else {
          const msg = data.errors?.[0]?.message || data.error || 'تعذرت مزامنة العملية';
          lastError = `${action.label}: ${msg}`;
          await offlineDB.pendingAdminActions.update(action.id, { lastError: msg });
          break;
        }
      } catch (err) {
        lastError = isOfflineNetworkError(err) ? 'تعذر الاتصال بالسيرفر؛ ستتم المحاولة عند عودة الإنترنت.' : 'تعذرت مزامنة عمليات الإدارة.';
        break;
      }
    }

    if (synced > 0 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('bon-admin-sync-completed'));
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('bon-admin-queue-changed'));
    }
  } finally {
    adminSyncInFlight = false;
  }

  return { synced, error: lastError };
}
