'use client';

import { useState, useEffect, useCallback, useSyncExternalStore, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { useAppStore } from '@/lib/store';
import { useOfflineSync } from '@/hooks/useOfflineSync';
import { createBarcodeScanner } from '@/lib/barcode-scanner';
import { parseWeightInput, weightFromPrice } from '@/lib/weight-quantity';
import { calculateCartPricing, finalLineTotal } from '@/lib/cart-pricing';
import { returnedByLine } from '@/lib/return-lines';
import { deductOfflineInventory } from '@/lib/offline-inventory';
import {
  offlineDB,
  type LocalCategory,
  type LocalItem,
  type LocalModifier,
  type LocalHall,
  type LocalTable,
  type LocalSalesOrder,
  type LocalCart,
  type LocalCartItem,
  type LocalCustomer,
  type LocalDiscountReason,
  type PaymentMethodType,
} from '@/lib/dexie';
import { 
  Coffee, LogOut, Wifi, WifiOff, Users, ShoppingBag, 
  Trash2, Plus, Minus, DollarSign, RefreshCw, 
  CheckCircle2, AlertCircle, X, PlusCircle, Printer, Lock,
  CreditCard, Smartphone, RotateCcw, UserPlus, Search, Wallet, Database
} from 'lucide-react';
import { NeonSpinner, NeonBadge } from '@/components/NeonSpinner';

const subscribeHydration = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;
const scheduleEffect = (work: () => void) => {
  let cancelled = false;
  queueMicrotask(() => { if (!cancelled) work(); });
  return () => { cancelled = true; };
};

interface POSInitialization {
  categories: Array<LocalCategory & { items: Array<Pick<LocalItem, 'id' | 'name' | 'price' | 'barcode' | 'stock' | 'tracksInventory' | 'deductions'>> }>;
  modifiers: LocalModifier[];
  inventory: Array<{ id: string; name: string; quantity: number; unit: string }>;
  halls: Array<LocalHall & { tables: Array<Pick<LocalTable, 'id' | 'name' | 'status'>> }>;
  customers?: LocalCustomer[];
  discountReasons?: LocalDiscountReason[];
  todayOrdersCount?: number;
}
interface ReturnableOrder {
  id: string;
  receiptNumber: string | null;
  createdAt: string;
  total: number;
  subtotal: number;
  returnedAmount: number;
  paymentMethod: PaymentMethodType;
  shiftId: string;
  customerId?: string | null;
  customerName?: string | null;
  customer?: { name: string } | null;
  items: Array<{ id: string; itemId: string; qty: number; unitPrice: number; totalPrice: number; stockSnapshot?: unknown; customerPriceFixed?: boolean; invoiceDiscountRate?: number | null; itemDiscountRate?: number; item: { name: string }; modifiers: Array<{ modifier: { name: string } | null }> }>;
  returns: Array<{ items: Array<{ id: string; itemId: string; quantity: number }> }>;
  creditPayments: Array<{ amountCents: number }>;
}

// Native browser UUID
const currentTimestamp = (): number => Date.now();

const generateUUID = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

const generateReceiptNumber = (): string => {
  const now = new Date();
  const dateKey = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  const receiptDate = [
    String(now.getDate()).padStart(2, '0'),
    String(now.getMonth() + 1).padStart(2, '0'),
    now.getFullYear(),
  ].join('-');
  const counterKey = `bon_receipt_counter_${dateKey}`;
  const nextNumber = Number.parseInt(localStorage.getItem(counterKey) || '0', 10) + 1;
  localStorage.setItem(counterKey, String(nextNumber));
  return `BON-${receiptDate}-${String(nextNumber).padStart(4, '0')}`;
};

export default function POSPage() {
  const router = useRouter();
  const {
    user,
    activeShift,
    setActiveShift,
    isOnline,
    activeHallId,
    activeTableId,
    setActiveHallId,
    setActiveTableId,
    logout,
  } = useAppStore();
  const { pendingCount, syncing, syncError, triggerSync } = useOfflineSync();

  // Local state for POS data loaded from Dexie
  const [loadingPOS, setLoadingPOS] = useState(true);
  const [categories, setCategories] = useState<LocalCategory[]>([]);
  const [items, setItems] = useState<LocalItem[]>([]);
  const [barcodeInput, setBarcodeInput] = useState('');
  const [uncertainOrder, setUncertainOrder] = useState<LocalSalesOrder | null>(null);
  const [confirmingOrder, setConfirmingOrder] = useState(false);
  const confirmingOrderRef = useRef(false);
  const [verificationMessage, setVerificationMessage] = useState('لم يتأكد رد الخادم على الفاتورة. أعد المحاولة للتحقق من نفس الفاتورة قبل إجراء بيع آخر.');
  useEffect(() => { return scheduleEffect(() => { try { const saved = localStorage.getItem('bon_uncertain_stock_order'); if (saved) setUncertainOrder(JSON.parse(saved)); } catch { /* Keep the lock until the saved transaction is investigated. */ } }); }, []);
  const [menuSearch, setMenuSearch] = useState('');
  const draggedCategory = useRef<string | null>(null);
  const draggedItem = useRef<string | null>(null);
  const [itemOrder, setItemOrder] = useState<Record<string, string[]>>({});
  useEffect(() => scheduleEffect(() => {
    try {
      const data = JSON.parse(localStorage.getItem('bon_item_order') || '{}');
      if (data && typeof data === 'object' && !Array.isArray(data)) setItemOrder(Object.fromEntries(Object.entries(data).filter(([, value]) => Array.isArray(value)).map(([key, value]) => [key, (value as unknown[]).filter((id): id is string => typeof id === 'string')])));
    } catch { /* Keep alphabetical order if stored preferences are invalid. */ }
  }), []);
  const scannerHandler = useRef<(code: string) => void>(() => {});
  const [modifiers, setModifiers] = useState<LocalModifier[]>([]);
  const [halls, setHalls] = useState<LocalHall[]>([]);
  const [tables, setTables] = useState<LocalTable[]>([]);
  const [customers, setCustomers] = useState<LocalCustomer[]>([]);
  const [discountReasons, setDiscountReasons] = useState<LocalDiscountReason[]>([]);

  // Selected category in menu
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);

  // Active cart (Takeaway or Table cart)
  const [cart, setCart] = useState<LocalCart | null>(null);

  // Customer selection in Cart
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [showAddCustomerModal, setShowAddCustomerModal] = useState(false);
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [newCustType, setNewCustType] = useState('INDIVIDUAL');
  const [customCustType, setCustomCustType] = useState('');
  const [newCustDiscount, setNewCustDiscount] = useState('0');
  const [newCustNotes, setNewCustNotes] = useState('');
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [weightEntry, setWeightEntry] = useState<{ item: LocalItem; modifiers: LocalModifier[]; comment: string } | null>(null);
  const [weightMode, setWeightMode] = useState<'weight' | 'price'>('weight');
  const [weightValue, setWeightValue] = useState('');

  // Payment Method selection & Cashout
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethodType>('CASH');
  const [initialCreditAmount, setInitialCreditAmount] = useState('');
  const [initialCreditMethod, setInitialCreditMethod] = useState<'CASH' | 'VISA' | 'INSTAPAY' | 'VODAFONE_CASH'>('CASH');
  const [cashOutAmount, setCashOutAmount] = useState('');
  const [cashOutFee, setCashOutFee] = useState('0');
  const cashOutValue = Number(cashOutAmount);
  const cashOutCharge = Number(cashOutFee || 0);
  const cashOutValid = Number.isFinite(cashOutValue) && cashOutValue > 0 && Number.isFinite(cashOutCharge) && cashOutCharge >= 0;
  const payableAmount = paymentMethod === 'CASH_OUT' && cashOutValid ? cashOutValue + cashOutCharge : (cart?.total || 0);

  // Modals
  const [showOpenShift, setShowOpenShift] = useState(false);
  const [showCloseShift, setShowCloseShift] = useState(false);
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [showModifiersModal, setShowModifiersModal] = useState(false);
  const [activeItemForMod, setActiveItemForMod] = useState<LocalItem | null>(null);
  const [selectedMods, setSelectedMods] = useState<string[]>([]);
  const [itemComment, setItemComment] = useState('');

  // Returns / Refund Modal
  const [showReturnModal, setShowReturnModal] = useState(false);
  const [returnSearchQuery, setReturnSearchQuery] = useState('');
  const [returnSearchDate, setReturnSearchDate] = useState('');
  const [returnAppliedSearch, setReturnAppliedSearch] = useState({ query: '', date: '' });
  const [returnNextCursor, setReturnNextCursor] = useState<string | null>(null);
  const [loadingReturnOrders, setLoadingReturnOrders] = useState(false);
  const [returnOrdersError, setReturnOrdersError] = useState('');
  const returnRequestId = useRef(0);
  const [recentCompletedOrders, setRecentCompletedOrders] = useState<ReturnableOrder[]>([]);
  const [selectedReturnOrder, setSelectedReturnOrder] = useState<ReturnableOrder | null>(null);
  const [returnQuantities, setReturnQuantities] = useState<Record<string, string>>({});
  const [correctionLineId, setCorrectionLineId] = useState('');
  const [replacementItemId, setReplacementItemId] = useState('');
  const [correctionQty, setCorrectionQty] = useState('');
  const [correctionUnitPrice, setCorrectionUnitPrice] = useState('');
  const [correctPaymentMethod, setCorrectPaymentMethod] = useState<'CASH' | 'VISA' | 'INSTAPAY' | 'VODAFONE_CASH' | 'DEFERRED'>('CASH');
  const [correctionPaidAmount, setCorrectionPaidAmount] = useState('');
  const [returnReason, setReturnReason] = useState('طلب العميل');
  const [returnRestock, setReturnRestock] = useState(true);
  const [creditReturnMethod, setCreditReturnMethod] = useState<'CASH' | 'VISA' | 'INSTAPAY' | 'VODAFONE_CASH'>('CASH');
  const [submittingReturn, setSubmittingReturn] = useState(false);

  // Existing shift from server

  // Shift inputs
  const [floatCash, setFloatCash] = useState('0');
  const [closedCash, setClosedCash] = useState('');
  const [closedInstaPay, setClosedInstaPay] = useState('');
  const [closedVisa, setClosedVisa] = useState('');
  const [closedVodafoneCash, setClosedVodafoneCash] = useState('');
  const [cashierName, setCashierName] = useState('');
  const [savedCashierNames, setSavedCashierNames] = useState<Array<{ id: string; name: string }>>([]);

  // Expense inputs
  const [expenseAmount, setExpenseAmount] = useState('');
  const [expenseReason, setExpenseReason] = useState('');

  // POS Action inputs
  const [discountVal, setDiscountVal] = useState('');
  const [discountMode, setDiscountMode] = useState<'percent' | 'amount'>('percent');
  const [discountReason, setDiscountReason] = useState('');
  const [discountReasonSearch, setDiscountReasonSearch] = useState('');

  // Receipt print state
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [showPaymentConfirm, setShowPaymentConfirm] = useState(false);
  const [receiptOrder, setReceiptOrder] = useState<LocalSalesOrder | null>(null);

  // Mobile responsiveness tab
  const [mobileTab, setMobileTab] = useState<'menu' | 'cart'>('menu');

  // Loading & Alert status
  const [alertMsg, setAlertMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const mounted = useSyncExternalStore(subscribeHydration, getClientSnapshot, getServerSnapshot);
  useEffect(() => {
    if (!mounted || !user) return;
    const orderId = new URLSearchParams(window.location.search).get('editOrder');
    if (!orderId) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(`/api/sales-orders/${encodeURIComponent(orderId)}`);
        const data = await response.json();
        if (!response.ok || !data.order || data.order.status !== 'COMPLETED') throw new Error(data.error || 'تعذر فتح الفاتورة المكتملة');
        if (cancelled) return;
        // Remove the one-shot link after loading; keep it available during React's effect retry.
        window.history.replaceState(window.history.state, '', '/pos');
        const order: ReturnableOrder = data.order;
        setReturnQuantities({});
        setReturnRestock(order.items.every(line => Array.isArray(line.stockSnapshot)));
        setCorrectPaymentMethod(['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'].includes(order.paymentMethod) ? order.paymentMethod as typeof correctPaymentMethod : 'CASH');
        setCorrectionPaidAmount('');
        setCorrectionLineId('');
        setReplacementItemId('');
        setSelectedReturnOrder(order);
        setShowReturnModal(true);
      } catch (error) {
        if (!cancelled) setAlertMsg({ type: 'error', text: error instanceof Error ? error.message : 'تعذر فتح الفاتورة' });
      }
    })();
    return () => { cancelled = true; };
  }, [mounted, user]);
  useEffect(() => {
    // Check active shift from server
    const checkServerShift = async () => {
      try {
        const res = await fetch('/api/shifts/active');
        if (res.ok) {
          const data = await res.json();
          const pending = await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count();
          if (data.activeShift) {
            if (pending === 0) setActiveShift(data.activeShift);
          } else if (pending === 0) {
            const current = useAppStore.getState().activeShift;
            if (current && !current.id.startsWith('offline-shift-')) {
              setActiveShift(null);
            }
          }
        }
      } catch (e) {
        console.error('Failed to check active shift:', e);
      }
    };

    // Fetch saved cashier names
    const fetchCashierNames = async () => {
      try {
        const res = await fetch('/api/cashier-names');
        if (res.ok) {
          const data = await res.json();
          setSavedCashierNames(data.cashierNames || []);
        }
      } catch (e) {
        console.error('Failed to fetch cashier names:', e);
      }
    };

    checkServerShift();
    fetchCashierNames();
  }, [setActiveShift]);

  // Do not replace local totals with server totals while sales are pending.
  useEffect(() => {
    const refreshShift = async () => {
      if (!useAppStore.getState().isOnline) return;
      try {
        if (await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count()) return;
        const response = await fetch('/api/shifts/active');
        if (!response.ok) return;
        const data = await response.json();
        if (await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count()) return;
        if (data.activeShift) {
          setActiveShift(data.activeShift);
        } else {
          const current = useAppStore.getState().activeShift;
          if (current && !current.id.startsWith('offline-shift-')) {
            setActiveShift(null);
          }
        }
      } catch (error) {
        console.error('Failed to refresh shift:', error);
      }
    };
    window.addEventListener('bon-sync-completed', refreshShift);
    const refreshOnFocus = () => { if (document.visibilityState === 'visible') void refreshShift(); };
    document.addEventListener('visibilitychange', refreshOnFocus);
    window.addEventListener('focus', refreshOnFocus);
    const refreshTimer = setInterval(refreshOnFocus, 15000);
    if (showCloseShift) void refreshShift();
    return () => { window.removeEventListener('bon-sync-completed', refreshShift); document.removeEventListener('visibilitychange', refreshOnFocus); window.removeEventListener('focus', refreshOnFocus); clearInterval(refreshTimer); };
  }, [showCloseShift, setActiveShift]);

  const handleAutoFillExpected = () => {
    if (!activeShift) return;
    setClosedCash(String((activeShift.expectedCash || 0).toFixed(2)));
    setClosedInstaPay(String((activeShift.expectedInstaPay || 0).toFixed(2)));
    setClosedVisa(String((activeShift.expectedVisa || 0).toFixed(2)));
    setClosedVodafoneCash(String((activeShift.expectedVodafoneCash || 0).toFixed(2)));
  };

  const triggerAlert = (type: 'success' | 'error', text: string) => {
    setAlertMsg({ type, text });
    setTimeout(() => setAlertMsg(null), 4000);
  };

  const orderCategoryItems = (categoryId: string) => {
    const saved = itemOrder[categoryId] || [];
    return items.filter(item => item.categoryId === categoryId).sort((a, b) => {
      const ai = saved.indexOf(a.id), bi = saved.indexOf(b.id);
      return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi) || a.name.localeCompare(b.name, 'ar');
    });
  };
  const moveItem = (itemId: string, targetId: string) => {
    if (!selectedCategoryId || itemId === targetId) return;
    const ordered = orderCategoryItems(selectedCategoryId).map(item => item.id);
    const from = ordered.indexOf(itemId), to = ordered.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ordered.splice(to, 0, ordered.splice(from, 1)[0]);
    const next = { ...itemOrder, [selectedCategoryId]: ordered };
    setItemOrder(next);
    try { localStorage.setItem('bon_item_order', JSON.stringify(next)); } catch { triggerAlert('error', 'تعذر حفظ ترتيب الأصناف على هذا الجهاز'); }
  };

  const ensureActiveShift = useCallback((): boolean => {
    if (!activeShift) {
      triggerAlert('error', 'يجب فتح وردية جديدة أولاً لبدء العمل والبيع.');
      setShowOpenShift(true);
      return false;
    }
    return true;
  }, [activeShift]);

  // Load POS initialization data
  const loadPOSData = useCallback(async () => {
    setLoadingPOS(true);
    try {
      if (isOnline && !(await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count())) {
        const res = await fetch('/api/pos-init').catch(() => null);
        if (res?.ok) {
          const data: POSInitialization = await res.json();

          await offlineDB.transaction('rw', [offlineDB.categories, offlineDB.items, offlineDB.modifiers, offlineDB.halls, offlineDB.diningTables, offlineDB.customers, offlineDB.discountReasons, offlineDB.inventory, offlineDB.salesOrders], async () => {
          if (await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count()) return;
          await offlineDB.categories.clear();
          await offlineDB.items.clear();
          await offlineDB.modifiers.clear();
          await offlineDB.halls.clear();
          await offlineDB.diningTables.clear();
          await offlineDB.inventory.clear();
          await offlineDB.inventory.bulkPut(data.inventory || []);

          if (data.customers) {
            await offlineDB.customers.clear();
            await offlineDB.customers.bulkPut(data.customers);
          }
          if (data.discountReasons) {
            await offlineDB.discountReasons.clear();
            await offlineDB.discountReasons.bulkPut(data.discountReasons);
          }

          await offlineDB.categories.bulkPut(data.categories.map((c) => ({ id: c.id, name: c.name })));

          const allItems: LocalItem[] = [];
          data.categories.forEach((c) => {
            c.items.forEach((i) => {
              allItems.push({ id: i.id, name: i.name, price: i.price, barcode: i.barcode, stock: i.stock, tracksInventory: i.tracksInventory, deductions: i.deductions, categoryId: c.id });
            });
          });
          await offlineDB.items.bulkPut(allItems);

          await offlineDB.modifiers.bulkPut(data.modifiers);
          await offlineDB.halls.bulkPut(data.halls.map((h) => ({ id: h.id, name: h.name })));

          const allTables: LocalTable[] = [];
          data.halls.forEach((h) => {
            h.tables.forEach((t) => {
              allTables.push({ id: t.id, name: t.name, hallId: h.id, status: t.status });
            });
          });
          await offlineDB.diningTables.bulkPut(allTables);

          });

          if (typeof data.todayOrdersCount === 'number') {
            const now = new Date();
            const dateKey = [
              now.getFullYear(),
              String(now.getMonth() + 1).padStart(2, '0'),
              String(now.getDate()).padStart(2, '0'),
            ].join('');
            const counterKey = `bon_receipt_counter_${dateKey}`;
            const currentLocal = Number.parseInt(localStorage.getItem(counterKey) || '0', 10);
            if (data.todayOrdersCount > currentLocal) {
              localStorage.setItem(counterKey, String(data.todayOrdersCount));
            }
          }
        }
      }

      // Load from Dexie
      const [dbCats, dbItems, dbMods, dbHalls, dbTables, dbCustomers, dbReasons] = await Promise.all([
        offlineDB.categories.toArray(),
        offlineDB.items.toArray(),
        offlineDB.modifiers.toArray(),
        offlineDB.halls.toArray(),
        offlineDB.diningTables.toArray(),
        offlineDB.customers.toArray(),
        offlineDB.discountReasons.toArray(),
      ]);

      const openTableIds = new Set(
        (await offlineDB.carts.toArray())
          .filter((localCart) => localCart.orderType === 'DINE_IN' && localCart.items.length > 0 && localCart.tableId)
          .map((localCart) => localCart.tableId!)
      );
      const resolvedTables = dbTables.map((table) =>
        openTableIds.has(table.id) ? { ...table, status: 'OCCUPIED' } : table
      );

      await offlineDB.diningTables.bulkPut(resolvedTables);

      const orderedCategories = [...dbCats].sort((a, b) => {
        if (a.name === 'خدمات') return 1;
        if (b.name === 'خدمات') return -1;
        return a.name.localeCompare(b.name, 'ar');
      });

      const savedOrder: string[] = (() => { try { const value = JSON.parse(localStorage.getItem('bon_category_order') || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } })();
      orderedCategories.sort((a, b) => { const ai = savedOrder.indexOf(a.id), bi = savedOrder.indexOf(b.id); return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi); });
      setCategories(orderedCategories);
      setItems(dbItems);
      setModifiers(dbMods);
      setHalls(dbHalls);
      setTables(resolvedTables);
      setCustomers(dbCustomers);
      setDiscountReasons(dbReasons);

      if (orderedCategories.length > 0) setSelectedCategoryId(current => current || orderedCategories[0].id);
      const currentHallId = useAppStore.getState().activeHallId;
      if (dbHalls.length > 0 && (!currentHallId || !dbHalls.some((hall) => hall.id === currentHallId))) {
        setActiveHallId(dbHalls[0].id);
      }
    } catch (error) {
      console.error('Error loading POS data:', error);
    } finally {
      setLoadingPOS(false);
    }
  }, [isOnline, setActiveHallId]);

  useEffect(() => {
    return scheduleEffect(() => { void loadPOSData(); });
  }, [loadPOSData]);

  useEffect(() => {
    const refreshWhenVisible = () => { if (document.visibilityState === 'visible' && useAppStore.getState().isOnline) void loadPOSData(); };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('bon-sync-completed', refreshWhenVisible);
    return () => { document.removeEventListener('visibilitychange', refreshWhenVisible); window.removeEventListener('bon-sync-completed', refreshWhenVisible); };
  }, [loadPOSData]);

  // Load Cart
  const loadCart = useCallback(async (id: string, type: 'DINE_IN' | 'TAKEAWAY', tableName: string | null = null) => {
    try {
      let localCart = await offlineDB.carts.get(id);
      if (!localCart) {
        localCart = {
          id,
          orderType: type,
          tableId: type === 'DINE_IN' ? id : null,
          tableName: type === 'DINE_IN' ? tableName : 'تيك أواي',
          items: [],
          subtotal: 0,
          discount: 0,
          discountRate: 0,
          tax: 0,
          total: 0,
          updatedAt: Date.now(),
        };
        await offlineDB.carts.put(localCart);
      }
      if ((useAppStore.getState().activeTableId || 'takeaway') !== id) return;
      setCart(localCart);
      setSelectedCustomerId(localCart.customerId || '');
      setDiscountReason(localCart.discountReason || '');
      setDiscountVal(localCart.discountRate && localCart.discountRate > 0 ? localCart.discountRate.toString() : '');
    } catch (e) {
      console.error('Error loading cart:', e);
    }
  }, [setDiscountReason]);

  useEffect(() => {
    return scheduleEffect(() => {
      if (activeTableId) {
        const activeTable = tables.find((t) => t.id === activeTableId);
        void loadCart(activeTableId, 'DINE_IN', activeTable?.name || null);
      } else void loadCart('takeaway', 'TAKEAWAY');
    });
  }, [activeTableId, tables, loadCart]);

  // Save and Recalculate Cart
  const saveAndRecalculateCart = async (
    updatedItems: LocalCartItem[],
    customDiscountRate: number | null = null,
    extraFields?: Partial<LocalCart>
  ) => {
    if (!cart) return;

    const rate = customDiscountRate !== null ? customDiscountRate : (cart.discountRate || 0);
    const { subtotal, total, discount: disc } = calculateCartPricing(updatedItems, rate);
    const tax = 0;

    const updatedCart: LocalCart = {
      ...cart,
      items: updatedItems,
      subtotal,
      discount: disc,
      discountRate: rate,
      tax,
      total,
      updatedAt: currentTimestamp(),
      ...extraFields,
    };

    if ((useAppStore.getState().activeTableId || 'takeaway') === updatedCart.id) setCart(updatedCart);
    await offlineDB.carts.put(updatedCart);
  };

  const addItemToCartDirectly = async (
    item: LocalItem,
    selectedModList: LocalModifier[],
    customUnitPrice?: number,
    comment = '',
    quantity = 1
  ) => {
    if (!cart) return;
    if (item.stock) {
      const inCart = cart.items.filter(line => line.itemId === item.id).reduce((sum, line) => sum + line.qty, 0);
      if (inCart + quantity > item.stock.quantity + 1e-8) { triggerAlert('error', `المخزون المتاح للصنف ${item.name}: ${item.stock.quantity} ${item.stock.unit}`); return; }
    }

    const modPriceImpact = selectedModList.reduce((acc, m) => acc + m.priceImpact, 0);
    const standardUnitPrice = customUnitPrice ?? (item.price + modPriceImpact);
    const fixed = customers.find(c => c.id === selectedCustomerId)?.itemPrices?.find(p => p.itemId === item.id);
    const unitPrice = fixed ? fixed.price + modPriceImpact : standardUnitPrice;

    // Each weighed package is a separate line, even for the same product.
    const existingIndex = item.stock && ['kg', 'g'].includes(item.stock.unit) ? -1 : cart.items.findIndex(
      (ci) =>
        ci.itemId === item.id &&
        ci.unitPrice === unitPrice &&
        !(ci.discountRate || 0) &&
        (ci.comment || '') === comment &&
        ci.modifiers.length === selectedModList.length &&
        ci.modifiers.every((cm) => selectedModList.some((sm) => sm.id === cm.modifierId))
    );

    const updatedItems = [...cart.items];

    if (existingIndex > -1) {
      const existing = updatedItems[existingIndex];
      updatedItems[existingIndex] = {
        ...existing,
        qty: Math.round((existing.qty + quantity) * 1000) / 1000,
        totalPrice: (Math.round((existing.qty + quantity) * 1000) / 1000) * unitPrice,
      };
    } else {
      const newItem: LocalCartItem = {
        id: generateUUID(),
        itemId: item.id,
        name: item.name,
        qty: quantity,
        unitPrice,
        standardUnitPrice,
        customerFixedPrice: Boolean(fixed),
        totalPrice: quantity * unitPrice,
        comment: comment || null,
        modifiers: selectedModList.map((m) => ({
          modifierId: m.id,
          name: m.name,
          unitPriceImpact: m.priceImpact,
        })),
      };
      updatedItems.push(newItem);
    }

    await saveAndRecalculateCart(updatedItems);

    if (cart.orderType === 'DINE_IN' && cart.tableId) {
      await offlineDB.diningTables.update(cart.tableId, { status: 'OCCUPIED' });
      setTables((prev) => prev.map((t) => (t.id === cart.tableId ? { ...t, status: 'OCCUPIED' } : t)));
    }
  };


  const beginAddItem = (item: LocalItem, selected: LocalModifier[] = [], comment = '') => {
    if (!item.stock || !['kg', 'g'].includes(item.stock.unit)) { void addItemToCartDirectly(item, selected, undefined, comment); return; }
    setWeightMode('weight'); setWeightValue(''); setWeightEntry({ item, modifiers: selected, comment });
  };

  // Add Item to Cart
  const handleItemClick = (item: LocalItem) => {
    if (!ensureActiveShift()) return;
    if (!cart || cart.id !== (useAppStore.getState().activeTableId || 'takeaway')) { triggerAlert('error', 'جاري تحميل السلة، حاول مرة أخرى'); return; }
    if (item.name === 'حجز عيد ميلاد') {
      const enteredPrice = window.prompt('اكتب قيمة حجز عيد الميلاد', '');
      if (enteredPrice === null) return;
      const price = Number(enteredPrice);
      if (!Number.isFinite(price) || price <= 0) {
        triggerAlert('error', 'اكتب قيمة حجز صحيحة أكبر من صفر.');
        return;
      }
      void addItemToCartDirectly(item, [], price);
      return;
    }

    beginAddItem(item);
  };

  const handleBarcode = (value: string) => {
    const code = value.trim();
    if (!code) return;
    const item = items.find(i => i.barcode === code);
    if (!item) { triggerAlert('error', `الباركود ${code} غير مسجل لأي صنف`); return; }
    handleItemClick(item);
  };
  useEffect(() => {
    scannerHandler.current = code => {
      if (showOpenShift || showCloseShift || showExpenseModal || showModifiersModal || showReturnModal || showPrintModal || showPaymentConfirm || showAddCustomerModal || weightEntry) return;
      handleBarcode(code);
    };
  });
  useEffect(() => {
    const scanner = createBarcodeScanner(code => scannerHandler.current(code));
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName || '') || event.ctrlKey || event.altKey || event.metaKey) {
        scanner.cancel();
        return;
      }
      if (scanner.feed(event.key) && event.key === 'Enter') event.preventDefault();
    };
    const cancel = () => scanner.cancel();
    window.addEventListener('keydown', onKey);
    window.addEventListener('focusin', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      scanner.cancel();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('focusin', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, []);

  // Open modifiers modal for customization
  const handleOpenModifiers = (e: React.MouseEvent, item: LocalItem) => {
    e.stopPropagation();
    if (!ensureActiveShift()) return;
    if (!cart || cart.id !== (useAppStore.getState().activeTableId || 'takeaway')) { triggerAlert('error', 'جاري تحميل السلة، حاول مرة أخرى'); return; }
    setActiveItemForMod(item);
    setSelectedMods([]);
    setItemComment('');
    setShowModifiersModal(true);
  };

  const confirmModifiers = () => {
    if (!activeItemForMod) return;
    const selectedModObjects = modifiers.filter((m) => selectedMods.includes(m.id));
    beginAddItem(activeItemForMod, selectedModObjects, itemComment.trim());
    setShowModifiersModal(false);
    setActiveItemForMod(null);
    setItemComment('');
  };

  const handleUpdateQty = async (cartItemId: string, delta: number) => {
    if (!cart) return;
    const target = cart.items.find(line => line.id === cartItemId);
    const product = items.find(item => item.id === target?.itemId);
    const weighted = product?.stock && ['kg', 'g'].includes(product.stock.unit);
    const step = weighted ? (product.stock?.unit === 'kg' ? 0.25 : 1) : 1;
    if (target && product?.stock && delta > 0 && cart.items.filter(line => line.itemId === product.id).reduce((sum, line) => sum + line.qty, 0) + step > product.stock.quantity + 1e-8) { triggerAlert('error', `المتاح ${product.stock.quantity} ${product.stock.unit}`); return; }
    const updatedItems = cart.items.map((item) => {
      if (item.id === cartItemId) {
        const newQty = Math.round((item.qty + delta * step) * 1000) / 1000;
        if (newQty <= 0) return item;
        return {
          ...item,
          qty: newQty,
          totalPrice: newQty * item.unitPrice * (1 - (item.discountRate || 0) / 100),
        };
      }
      return item;
    });
    await saveAndRecalculateCart(updatedItems);
  };

  const handleRemoveItem = async (cartItemId: string) => {
    if (!cart) return;
    const updatedItems = cart.items.filter((item) => item.id !== cartItemId);
    await saveAndRecalculateCart(updatedItems);

    if (updatedItems.length === 0 && cart.orderType === 'DINE_IN' && cart.tableId) {
      await offlineDB.diningTables.update(cart.tableId, { status: 'VACANT' });
      setTables((prev) => prev.map((t) => (t.id === cart.tableId ? { ...t, status: 'VACANT' } : t)));
    }
  };

  const handleClearCart = async () => {
    if (!cart) return;
    await saveAndRecalculateCart([], 0, {
      customerId: null,
      customerName: null,
      discountReason: null,
    });

    if (cart.orderType === 'DINE_IN' && cart.tableId) {
      await offlineDB.diningTables.update(cart.tableId, { status: 'VACANT' });
      setTables((prev) => prev.map((t) => (t.id === cart.tableId ? { ...t, status: 'VACANT' } : t)));
    }
    setDiscountVal('');
    setDiscountReason('');
    setSelectedCustomerId('');
  };

  // Discount Handlers
  const handleDiscountChange = (value: string) => {
    setDiscountVal(value);
    if (!cart) return;

    const enteredDiscount = value === '' ? 0 : Number(value);
    if (!Number.isFinite(enteredDiscount) || enteredDiscount < 0) return;

    const discount = Math.min(enteredDiscount, 100);
    if (discount !== enteredDiscount) setDiscountVal(String(discount));
    void saveAndRecalculateCart(cart.items, discount);
  };

  const addDiscountReason = async () => {
    const entered = window.prompt('اكتب اسم الجهة أو سبب الخصم الجديد:');
    const reason = entered?.trim();
    if (!reason) return;
    try {
      const response = await fetch('/api/discount-reasons', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'تعذر إضافة جهة الخصم');
      setDiscountReasons(current => [...current, data.reason].sort((a, b) => a.reason.localeCompare(b.reason, 'ar')));
      await offlineDB.discountReasons.put(data.reason);
      setDiscountReason(data.reason.reason);
      if (cart) await saveAndRecalculateCart(cart.items, null, { discountReason: data.reason.reason });
    } catch (error) { triggerAlert('error', error instanceof Error ? error.message : 'تعذر إضافة جهة الخصم'); }
  };

  const handleItemDiscount = (id: string, value: string) => {
    if (!cart) return;
    if (cart.items.find(item => item.id === id)?.customerFixedPrice) return;
    const rate = value === '' ? 0 : Number(value);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) return;
    void saveAndRecalculateCart(cart.items.map(item => item.id === id
      ? { ...item, discountRate: rate, totalPrice: item.qty * item.unitPrice * (1 - rate / 100) }
      : item));
  };

  // Customer Select Handler
  const handleSelectCustomer = async (custId: string, newCustomer?: LocalCustomer) => {
    setSelectedCustomerId(custId);
    const customer = newCustomer ?? customers.find((c) => c.id === custId);
    const repriced = (cart?.items || []).map(line => {
      const standard = line.standardUnitPrice ?? line.unitPrice;
      const fixed = customer?.itemPrices?.find(p => p.itemId === line.itemId);
      const price = fixed ? fixed.price + line.modifiers.reduce((sum, m) => sum + m.unitPriceImpact, 0) : standard;
      const discountRate = fixed ? 0 : (line.discountRate || 0);
      return { ...line, standardUnitPrice: standard, unitPrice: price, customerFixedPrice: Boolean(fixed), discountRate, totalPrice: line.qty * price * (1 - discountRate / 100) };
    });
    if (!custId) {
      await saveAndRecalculateCart(repriced, 0, { customerId: null, customerName: null, discountReason: null });
      setDiscountVal('');
      setDiscountReason('');
      return;
    }

    if (customer) {
      const discount = customer.discountRate || 0;
      setDiscountVal(String(discount));
      const reasonLabel = `خصم ${getCustomerTypeLabel(customer.type)} - ${customer.name}`;
      setDiscountReason(reasonLabel);
      await saveAndRecalculateCart(repriced, discount, {
        customerId: customer.id,
        customerName: customer.name,
        discountReason: reasonLabel,
      });
      triggerAlert('success', `تم تطبيق خصم ${discount}% الخاص بالعميل ${customer.name}`);
    }
  };

  const getCustomerTypeLabel = (type: string) => {
    switch (type) {
      case 'COMPANY': return 'شركات';
      case 'HOSPITAL': return 'مستشفيات';
      case 'CAFE': return 'كافيهات';
      case 'INDIVIDUAL': return 'زبون مميز';
      case 'WHOLESALE': return 'جملة';
      default: return type || 'عميل';
    }
  };

  // Quick Add Customer Modal Submit
  const handleQuickAddCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCustName.trim()) return;
    setSavingCustomer(true);
    try {
      const res = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newCustName.trim(),
          phone: newCustPhone.trim() || null,
          type: newCustType === 'OTHER' && customCustType.trim() ? customCustType.trim() : newCustType,
          discountRate: parseFloat(newCustDiscount) || 0,
          notes: newCustNotes.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'فشل حفظ العميل');

      await offlineDB.customers.put(data.customer);
      setCustomers((prev) => [...prev, data.customer].sort((a, b) => a.name.localeCompare(b.name, 'ar')));
      await handleSelectCustomer(data.customer.id, data.customer);
      setShowAddCustomerModal(false);
      setNewCustName('');
      setNewCustPhone('');
      setNewCustDiscount('0');
      setNewCustNotes('');
      triggerAlert('success', 'تمت إضافة العميل وتطبيقه على الفاتورة بنجاح!');
    } catch (caught: unknown) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
      triggerAlert('error', err.message || 'خطأ في إضافة العميل');
    } finally {
      setSavingCustomer(false);
    }
  };

  // 5. Complete / Place Order
  const handleCompleteOrder = async (shouldPrint = true) => {
    if (confirmingOrderRef.current) return;
    if (!cart || (!uncertainOrder && paymentMethod !== 'CASH_OUT' && cart.items.length === 0)) {
      triggerAlert('error', 'الفاتورة فاضية مقدرش أقفلها');
      return;
    }
    if (!uncertainOrder && paymentMethod === 'CASH_OUT' && (cart.items.length > 0 || !cashOutValid)) {
      triggerAlert('error', 'الكاش آوت عملية منفصلة: أفرغ السلة واكتب مبلغ السحب والعمولة بشكل صحيح');
      return;
    }
    if (!uncertainOrder && paymentMethod === 'DEFERRED' && (!selectedCustomerId || !isOnline)) {
      triggerAlert('error', 'البيع الآجل يتطلب عميلًا مسجلًا والاتصال بالخادم.');
      return;
    }
    const initialCredit = initialCreditAmount.trim() === '' ? 0 : Number(initialCreditAmount);
    const initialCents = Math.round(initialCredit * 100);
    if (!uncertainOrder && paymentMethod === 'DEFERRED' && (!Number.isFinite(initialCredit) || !Number.isSafeInteger(initialCents) || initialCredit < 0 || Math.abs(initialCredit * 100 - initialCents) > 1e-7 || (initialCents > 0 && initialCents >= Math.round(cart.total * 100)))) {
      triggerAlert('error', 'الدفعة الأولى يجب أن تكون أقل من إجمالي الفاتورة وبحد أقصى منزلتين عشريتين. للسداد الكامل اختر طريقة دفع عادية.');
      return;
    }

    if (!activeShift) {
      triggerAlert('error', 'مفيش شفت مفتوح حالياً. لازم تفتح الشفت الأول.');
      setShowOpenShift(true);
      return;
    }

    if (!uncertainOrder && cart.discount > 0 && !discountReason.trim() && !cart.items.some(item => (item.discountRate || 0) > 0)) {
      triggerAlert('error', 'اكتب أو اختر سبب الخصم قبل إتمام الفاتورة.');
      return;
    }

    try {
      const printReceipt = uncertainOrder ? localStorage.getItem('bon_uncertain_print') !== 'false' : shouldPrint;
      const orderId = generateUUID();
      const clientCustomer = customers.find((c) => c.id === selectedCustomerId);

      const isCashOut = paymentMethod === 'CASH_OUT';
      const cOutAmt = isCashOut ? cashOutValue : 0;
      const cOutFee = isCashOut ? cashOutCharge : 0;

      const newOrder: LocalSalesOrder = uncertainOrder || {
        id: orderId,
        receiptNumber: generateReceiptNumber(),
        shiftId: activeShift.id,
        ...(activeShift.id.startsWith('offline-shift-') ? { offlineShift: { userId: activeShift.userId, cashierName: activeShift.cashierName || user?.name || 'كاشير', floatCash: activeShift.floatCash, openedAt: activeShift.openedAt } } : {}),
        tableId: cart.tableId,
        customerId: clientCustomer?.id || null,
        customerName: clientCustomer?.name || null,
        orderType: cart.orderType,
        paymentMethod,
        ...(paymentMethod === 'DEFERRED' && initialCents > 0 ? { initialPayment: { amountCents: initialCents, paymentMethod: initialCreditMethod } } : {}),
        cashOutAmount: isCashOut ? cOutAmt : undefined,
        cashOutFee: isCashOut ? cOutFee : undefined,
        status: 'COMPLETED',
        subtotal: isCashOut ? payableAmount : cart.subtotal,
        discount: isCashOut ? 0 : cart.discount,
        discountReason: cart.discount > 0 ? (discountReason.trim() || 'خصم أصناف') : null,
        tax: cart.tax,
        total: isCashOut ? payableAmount : cart.total,
        createdAt: new Date().toISOString(),
        items: cart.items.map((i) => ({
          id: i.id,
          itemId: i.itemId,
          qty: i.qty,
          unitPrice: i.unitPrice,
          totalPrice: finalLineTotal(i, cart.discountRate || 0),
          customerPriceFixed: i.customerFixedPrice === true,
          invoiceDiscountRate: cart.discountRate || 0,
          itemDiscountRate: i.discountRate || 0,
          comment: i.comment || null,
          modifiers: i.modifiers.map((m) => ({
            modifierId: m.modifierId,
            unitPriceImpact: m.unitPriceImpact,
          })),
        })),
        syncStatus: 'PENDING',
      };

      if (isOnline && !uncertainOrder && await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count()) { triggerAlert('error', 'تتم مزامنة فواتير سابقة أولاً؛ راجع الفواتير المعلقة قبل تسجيل فاتورة جديدة.'); void triggerSync(); return; }
      const mustVerify = Boolean(uncertainOrder) || (isOnline && newOrder.items.length > 0);
      if (mustVerify) {
        if (!isOnline) { const message = 'يلزم الاتصال بالخادم لتأكيد الفاتورة ومنع بيع أكثر من المتاح.'; if (uncertainOrder) setVerificationMessage(message); else triggerAlert('error', message); return; }
        confirmingOrderRef.current = true;
        setConfirmingOrder(true);
        localStorage.setItem('bon_uncertain_stock_order', JSON.stringify(newOrder));
        localStorage.setItem('bon_uncertain_print', String(printReceipt));
        setUncertainOrder(newOrder);
        let response: Response;
        try { response = await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orders: [newOrder] }) }); }
        catch { confirmingOrderRef.current = false; setConfirmingOrder(false); setVerificationMessage('تعذر الوصول للخادم. أعد المحاولة للتحقق من نفس الفاتورة بعد الاتصال.'); return; }
        let result: { syncedIds?: string[]; errors?: Array<{ message: string }> };
        try { result = await response.json(); } catch { confirmingOrderRef.current = false; setConfirmingOrder(false); setVerificationMessage('رد الخادم غير واضح. أعد المحاولة للتحقق من نفس الفاتورة.'); return; }
        if (!response.ok || !result.syncedIds?.includes(newOrder.id)) {
          const message = result.errors?.[0]?.message || 'تعذر التأكد من الفاتورة؛ أعد المحاولة بنفس الفاتورة.';
          if (response.ok && ['المخزون غير كاف', 'كمية الصنف غير صالحة', 'مبلغ الدفعة الأولى', 'يلزم وردية مفتوحة لتسجيل الآجل', 'البيع الآجل يتطلب'].some(reason => message.includes(reason))) { localStorage.removeItem('bon_uncertain_stock_order'); localStorage.removeItem('bon_uncertain_print'); setUncertainOrder(null); void loadPOSData(); triggerAlert('error', message); } else { setVerificationMessage(message); }
          confirmingOrderRef.current = false; setConfirmingOrder(false); return;
        }
        newOrder.syncStatus = 'SYNCED';
      }
      // Persist the confirmed order before releasing the retry lock.
      if (!isOnline && !uncertainOrder) { confirmingOrderRef.current = true; setConfirmingOrder(true); }
      const wasAlreadyStored = (await offlineDB.salesOrders.get(newOrder.id))?.syncStatus === 'SYNCED';
      if (!isOnline && !uncertainOrder) {
        const updatedItems = await offlineDB.transaction('rw', [offlineDB.salesOrders, offlineDB.inventory, offlineDB.items, offlineDB.modifiers, offlineDB.carts], async () => {
          if (await offlineDB.salesOrders.get(newOrder.id)) throw new Error('الفاتورة محفوظة بالفعل؛ تحقق من الفواتير المعلقة.');
          const [materials, localItems, localModifiers] = await Promise.all([offlineDB.inventory.toArray(), offlineDB.items.toArray(), offlineDB.modifiers.toArray()]);
          const updated = deductOfflineInventory(materials, localItems, localModifiers, newOrder.items);
          newOrder.items = newOrder.items.map(line => ({ ...line, offlineStockSnapshot: [...(localItems.find(item => item.id === line.itemId)?.deductions || []), ...line.modifiers.flatMap(modifier => localModifiers.find(entry => entry.id === modifier.modifierId)?.deductions || [])].map(deduction => ({ materialId: deduction.materialId, quantity: deduction.quantity * line.qty })) }));
          await offlineDB.inventory.bulkPut(updated.materials);
          await offlineDB.items.bulkPut(updated.items);
          await offlineDB.salesOrders.add(newOrder);
          await offlineDB.carts.delete(newOrder.tableId || 'takeaway');
          return updated.items;
        });
        setItems(updatedItems);
      } else await offlineDB.salesOrders.put(newOrder);

      // 2. Local shift statistics updates
      if (activeShift && activeShift.id === newOrder.shiftId && !wasAlreadyStored) {
        const updatedExpected = { ...activeShift };
        const orderNet = newOrder.total;
        if (newOrder.paymentMethod === 'CASH') {
          updatedExpected.expectedCash = (updatedExpected.expectedCash || 0) + orderNet;
        } else if (newOrder.paymentMethod === 'INSTAPAY') {
          updatedExpected.expectedInstaPay = (updatedExpected.expectedInstaPay || 0) + orderNet;
        } else if (newOrder.paymentMethod === 'VISA') {
          updatedExpected.expectedVisa = (updatedExpected.expectedVisa || 0) + orderNet;
        } else if (newOrder.paymentMethod === 'VODAFONE_CASH') {
          updatedExpected.expectedVodafoneCash = (updatedExpected.expectedVodafoneCash || 0) + orderNet;
        } else if (newOrder.paymentMethod === 'CASH_OUT') {
          const handedCash = newOrder.cashOutAmount || 0;
          updatedExpected.expectedCash = (updatedExpected.expectedCash || 0) - handedCash;
          updatedExpected.expectedVisa = (updatedExpected.expectedVisa || 0) + orderNet;
          updatedExpected.expectedCashOut = (updatedExpected.expectedCashOut || 0) + handedCash;
        }
        if (newOrder.paymentMethod === 'DEFERRED' && newOrder.initialPayment) {
          const paid = newOrder.initialPayment.amountCents / 100;
          if (newOrder.initialPayment.paymentMethod === 'CASH') updatedExpected.expectedCash = (updatedExpected.expectedCash || 0) + paid;
          else if (newOrder.initialPayment.paymentMethod === 'VISA') updatedExpected.expectedVisa = (updatedExpected.expectedVisa || 0) + paid;
          else if (newOrder.initialPayment.paymentMethod === 'INSTAPAY') updatedExpected.expectedInstaPay = (updatedExpected.expectedInstaPay || 0) + paid;
          else updatedExpected.expectedVodafoneCash = (updatedExpected.expectedVodafoneCash || 0) + paid;
        }
        setActiveShift(updatedExpected);
      }

      // 3. Set table status to VACANT
      if (newOrder.orderType === 'DINE_IN' && newOrder.tableId) {
        await offlineDB.diningTables.update(newOrder.tableId, { status: 'VACANT' });
        setTables((prev) => prev.map((t) => (t.id === newOrder.tableId ? { ...t, status: 'VACANT' } : t)));
      }

      // Clear active cart
      const orderCartId = newOrder.tableId || 'takeaway';
      await offlineDB.carts.delete(orderCartId);
      if (mustVerify) { localStorage.removeItem('bon_uncertain_stock_order'); localStorage.removeItem('bon_uncertain_print'); setUncertainOrder(null); confirmingOrderRef.current = false; setConfirmingOrder(false); void loadPOSData(); }
      setCart({
        ...cart,
        items: [],
        subtotal: 0,
        discount: 0,
        tax: 0,
        total: 0,
        customerId: null,
        customerName: null,
        discountReason: null,
      });
      setDiscountVal('0');
      setDiscountReason('');
      setSelectedCustomerId('');
      setCashOutAmount('');
      setCashOutFee('0');
      setInitialCreditAmount('');
      setPaymentMethod('CASH');
      confirmingOrderRef.current = false; setConfirmingOrder(false);

      // 4. Trigger print
      if (printReceipt) {
        setReceiptOrder(newOrder);
        setShowPrintModal(true);
        setTimeout(() => window.print(), 150);
      }

      triggerAlert('success', isOnline ? 'تم حفظ الأوردر وتقفيل الحساب!' : 'تم حفظ الفاتورة على هذا الجهاز وتنتظر المزامنة عند عودة الاتصال.');
      triggerSync();
    } catch (e) {
      confirmingOrderRef.current = false; setConfirmingOrder(false);
      console.error('Failed to complete order:', e);
      triggerAlert('error', e instanceof Error ? e.message : 'حصل خطأ ومقدرناش نحفظ الأوردر.');
    }
  };

  // Returns / Refund Handler
  const loadReturnOrders = async (query: string, date: string, cursor?: string) => {
    const requestId = ++returnRequestId.current;
    setLoadingReturnOrders(true); setReturnOrdersError('');
    if (!cursor) { setRecentCompletedOrders([]); setReturnNextCursor(null); setReturnAppliedSearch({ query, date }); }
    try {
      const params = new URLSearchParams();
      if (query.trim()) params.set('q', query.trim());
      if (date) params.set('date', date);
      if (cursor) params.set('cursor', cursor);
      const response = await fetch(`/api/returnable-orders?${params}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'تعذر تحميل الفواتير');
      if (requestId !== returnRequestId.current) return;
      setRecentCompletedOrders(previous => cursor ? [...previous, ...(data.orders || [])] : (data.orders || []));
      setReturnNextCursor(data.nextCursor || null);
    } catch (error) {
      if (requestId === returnRequestId.current) setReturnOrdersError(error instanceof Error ? error.message : 'تعذر تحميل الفواتير');
    } finally { if (requestId === returnRequestId.current) setLoadingReturnOrders(false); }
  };

  const openReturnModal = async () => {
    setShowReturnModal(true);
    setSelectedReturnOrder(null);
    setReturnQuantities({});
    setCorrectionLineId(''); setReplacementItemId('');
    setReturnSearchQuery(''); setReturnSearchDate('');
    await loadReturnOrders('', '');
  };

  const handleProcessReturn = async () => {
    if (!selectedReturnOrder) return;
    if (!activeShift) { triggerAlert('error', 'افتح وردية حالية أولاً لإتمام المرتجع'); return; }
    let previous: Map<string, number>;
    try { previous = returnedByLine(selectedReturnOrder.items, selectedReturnOrder.returns.flatMap(ret => ret.items)); }
    catch (error) { triggerAlert('error', error instanceof Error ? error.message : 'تعذر تحديد سطور المرتجع'); return; }
    const selected = selectedReturnOrder.items.map(line => ({ lineId: line.id, itemId: line.itemId, quantity: Number(returnQuantities[line.id] || 0), gross: line.totalPrice, sold: line.qty })).filter(line => line.quantity > 0);
    if (!selected.length) { triggerAlert('error', 'اختار كمية صنف واحد على الأقل'); return; }
    const gross = selected.reduce((sum, line) => sum + line.gross * line.quantity / line.sold, 0);
    const allReturned = selectedReturnOrder.items.every(line => {
      return Math.abs((previous.get(line.id) || 0) + Number(returnQuantities[line.id] || 0) - line.qty) < 1e-7;
    });
    const remainingRefund = selectedReturnOrder.total - (selectedReturnOrder.returnedAmount || 0);
    const lineTotal = selectedReturnOrder.items.reduce((sum, item) => sum + item.totalPrice, 0);
    const refund = allReturned ? remainingRefund : Math.min(remainingRefund, Math.round((gross / lineTotal * selectedReturnOrder.total) * 100) / 100);
    if (!Number.isFinite(refund) || refund <= 0) { triggerAlert('error', 'قيمة المرتجع غير صالحة'); return; }
    let currentShift = activeShift;
    if (currentShift.id.startsWith('offline-shift-')) {
      try {
        const shiftRes = await fetch('/api/shifts/active');
        if (shiftRes.ok) {
          const shiftData = await shiftRes.json();
          if (shiftData.activeShift) {
            currentShift = shiftData.activeShift;
            setActiveShift(shiftData.activeShift);
          }
        }
      } catch { /* Proceed with current shift if offline check fails */ }
    }
    setSubmittingReturn(true);
    try {
      const res = await fetch('/api/returns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: selectedReturnOrder.id,
          receiptNumber: selectedReturnOrder.receiptNumber,
          shiftId: currentShift.id,
          refundAmount: refund,
          paymentMethod: selectedReturnOrder.paymentMethod === 'DEFERRED' ? creditReturnMethod : selectedReturnOrder.paymentMethod === 'CASH_OUT' ? 'VISA' : (selectedReturnOrder.paymentMethod || 'CASH'),
          reason: returnReason.trim(),
          cashierName: currentShift.cashierName || user?.name,
          restockItems: returnRestock,
          items: selected.map((oi) => ({
            itemId: oi.itemId,
            lineId: oi.lineId,
            quantity: oi.quantity,
            refundPrice: Math.round(oi.gross * oi.quantity / oi.sold / lineTotal * selectedReturnOrder.total * 100) / 100,
          })),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        if (data.error === 'يجب تسجيل المرتجع في وردية مفتوحة') {
          const shiftRes = await fetch('/api/shifts/active').catch(() => null);
          const shiftData = shiftRes?.ok ? await shiftRes.json().catch(() => null) : null;
          if (shiftData?.activeShift) {
            setActiveShift(shiftData.activeShift);
            throw new Error('تم تحديث بيانات الوردية المفتوحة؛ اضغط تأكيد المرتجع مرة أخرى.');
          }
          setActiveShift(null);
          setShowReturnModal(false);
          setShowOpenShift(true);
          throw new Error('الوردية المسجلة مغلقة؛ يرجى فتح وردية جديدة أولاً.');
        }
        throw new Error(data.error || 'فشلت عملية الإرجاع');
      }

      const updatedShift = { ...currentShift };
      const paidRefund = selectedReturnOrder.paymentMethod === 'DEFERRED' ? (data.returnRecord.cashRefundCents || 0) / 100 : refund;
      const refundMethod = selectedReturnOrder.paymentMethod === 'DEFERRED' ? creditReturnMethod : selectedReturnOrder.paymentMethod;
      if (refundMethod === 'CASH') updatedShift.expectedCash -= paidRefund;
      else if (refundMethod === 'VISA') updatedShift.expectedVisa -= paidRefund;
      else if (refundMethod === 'INSTAPAY') updatedShift.expectedInstaPay -= paidRefund;
      else if (refundMethod === 'VODAFONE_CASH') updatedShift.expectedVodafoneCash = (updatedShift.expectedVodafoneCash || 0) - paidRefund;
      setActiveShift(updatedShift);

      triggerAlert('success', `تم إرجاع الفاتورة ${selectedReturnOrder.receiptNumber} بنجاح!`);
      setShowReturnModal(false);
      setSelectedReturnOrder(null);
    } catch (caught: unknown) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
      triggerAlert('error', err.message || 'خطأ في معالجة المرتجع');
    } finally {
      setSubmittingReturn(false);
    }
  };

  const handleCorrectOrder = async () => {
    if (!selectedReturnOrder || !activeShift) return;
    const line = selectedReturnOrder.items.find(item => item.id === correctionLineId);
    const replacement = items.find(item => item.id === replacementItemId);
    if (!line || !replacement) { triggerAlert('error', 'اختر السطر والصنف البديل أولاً'); return; }
    const targetQty = correctionQty.trim() ? Number(correctionQty) : line.qty;
    const hasOverridePrice = correctionUnitPrice.trim() !== '';
    const overridePriceVal = hasOverridePrice ? Number(correctionUnitPrice) : null;
    if (!Number.isFinite(targetQty) || targetQty <= 0) { triggerAlert('error', 'أدخل كمية صحيحة أكبر من صفر'); return; }
    if (overridePriceVal !== null && (!Number.isFinite(overridePriceVal) || overridePriceVal < 0)) { triggerAlert('error', 'أدخل سعراً صحيحاً'); return; }
    const sameNoChange = line.itemId === replacement.id && Math.abs(targetQty - line.qty) < 1e-7 && (overridePriceVal === null || Math.abs(overridePriceVal - line.unitPrice) < 1e-6);
    if (sameNoChange) { triggerAlert('error', 'اختر صنفاً مختلفاً أو عدّل الكمية أو السعر'); return; }
    if (selectedReturnOrder.shiftId !== activeShift.id || selectedReturnOrder.returns.length) { triggerAlert('error', 'التصحيح متاح فقط في وردية الفاتورة المفتوحة وقبل تسجيل أي مرتجع'); return; }
    const lineSum = selectedReturnOrder.items.reduce((sum, item) => sum + item.totalPrice, 0);
    const originalGross = line.qty * line.unitPrice;
    if (lineSum <= 0 || originalGross <= 0) { triggerAlert('error', 'لا يمكن حساب فرق هذه الفاتورة تلقائياً'); return; }
    const customerPrice = customers.find(c => c.id === selectedReturnOrder.customerId)?.itemPrices?.find(p => p.itemId === replacement.id);
    if (line.invoiceDiscountRate == null && customerPrice) { triggerAlert('error', 'هذه فاتورة قديمة؛ استخدم المرتجع وسجّل الصنف بسعر العميل في فاتورة جديدة'); return; }
    const replacementPrice = overridePriceVal !== null ? overridePriceVal : (customerPrice?.price ?? replacement.price);
    const newLine = overridePriceVal !== null
      ? Math.round(replacementPrice * targetQty * 100) / 100
      : line.invoiceDiscountRate == null
        ? replacementPrice * targetQty * line.totalPrice / originalGross
        : replacementPrice * targetQty * (customerPrice ? 1 : (1 - (line.itemDiscountRate || 0) / 100) * (1 - line.invoiceDiscountRate / 100));
    const newTotal = line.invoiceDiscountRate == null ? Math.round((lineSum - line.totalPrice + newLine) * selectedReturnOrder.total / lineSum * 100) / 100 : Math.round((selectedReturnOrder.total - line.totalPrice + newLine) * 100) / 100;
    const delta = Math.round((newTotal - selectedReturnOrder.total) * 100) / 100;
    const settlement = selectedReturnOrder.paymentMethod === 'DEFERRED'
      ? delta > 0 ? `زيادة الدين ${delta.toFixed(2)} جنيه` : delta < 0 ? `تخفيض الدين ${Math.abs(delta).toFixed(2)} جنيه` : 'لا يوجد فرق سعر'
      : delta > 0 ? `تحصيل ${delta.toFixed(2)} جنيه من العميل` : delta < 0 ? `إرجاع ${Math.abs(delta).toFixed(2)} جنيه للعميل` : 'لا يوجد فرق سعر';
    if (!window.confirm(`تعديل ${line.item.name} → ${replacement.name} (كمية ${targetQty}، سعر الوحدة ${replacementPrice.toFixed(2)} ج)؟\n${settlement}\nسيتم تحديث المخزون تلقائياً.`)) return;
    setSubmittingReturn(true);
    try {
      const response = await fetch(`/api/sales-orders/${selectedReturnOrder.id}/correct`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lineId: line.id, oldItemId: line.itemId, replacementId: replacement.id, shiftId: activeShift.id, expectedTotal: selectedReturnOrder.total, expectedReplacementPrice: replacement.price, expectedCustomerPrice: customerPrice?.price ?? null, overrideQty: targetQty, ...(overridePriceVal !== null ? { overrideUnitPrice: overridePriceVal } : {}) }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'تعذر تصحيح الفاتورة');
      triggerAlert('success', `تم تعديل الفاتورة. ${settlement}`);
      setSelectedReturnOrder(null); setShowReturnModal(false); setCorrectionLineId(''); setReplacementItemId(''); setCorrectionQty(''); setCorrectionUnitPrice('');
      void loadPOSData();
      try { const shiftResponse = await fetch('/api/shifts/active'); if (shiftResponse.ok) { const shiftData = await shiftResponse.json(); if (shiftData.activeShift) setActiveShift(shiftData.activeShift); } } catch { /* The correction is already saved; the shift refresh can retry later. */ }
    } catch (error) { triggerAlert('error', error instanceof Error ? error.message : 'تعذر تصحيح الفاتورة'); }
    finally { setSubmittingReturn(false); }
  };

  const handleCorrectPayment = async () => {
    if (!selectedReturnOrder || !activeShift || submittingReturn) return;
    const order = selectedReturnOrder;
    if (order.shiftId !== activeShift.id || order.returns.length || order.returnedAmount) { triggerAlert('error', 'تصحيح الدفع متاح في وردية الفاتورة المفتوحة وقبل المرتجعات'); return; }
    if (order.paymentMethod === correctPaymentMethod) { triggerAlert('error', 'اختر طريقة دفع مختلفة'); return; }
    const paid = correctionPaidAmount.trim() ? Number(correctionPaidAmount) : 0;
    const paidCents = Math.round(paid * 100);
    if (correctPaymentMethod === 'DEFERRED' && (!order.customerId || !Number.isFinite(paid) || !Number.isSafeInteger(paidCents) || paid < 0 || Math.abs(paid * 100 - paidCents) > 1e-7 || paidCents >= Math.round(order.total * 100))) { triggerAlert('error', 'يلزم عميل مسجل ومبلغ مدفوع أقل من الإجمالي لتحويل الفاتورة لآجل'); return; }
    if (!window.confirm(`تعديل طريقة الدفع للفاتورة ${order.receiptNumber || ''} من ${getPaymentMethodArabic(order.paymentMethod)} إلى ${getPaymentMethodArabic(correctPaymentMethod)}؟${correctPaymentMethod === 'DEFERRED' ? `\nالمدفوع فعلياً ${paid.toFixed(2)} ج والباقي ${(order.total - paid).toFixed(2)} ج آجل.` : ''}\nسيتم تعديل إجماليات الوردية دون تغيير قيمة الفاتورة.`)) return;
    setSubmittingReturn(true);
    try {
      const response = await fetch(`/api/sales-orders/${order.id}/payment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shiftId: activeShift.id, expectedMethod: order.paymentMethod, paymentMethod: correctPaymentMethod, expectedTotal: order.total, ...(correctPaymentMethod === 'DEFERRED' ? { paidNowCents: paidCents } : {}) }) });
      const data = await response.json();
      if (!response.ok) { triggerAlert('error', data.error || 'تعذر تعديل طريقة الدفع'); return; }
      setSelectedReturnOrder(null); setShowReturnModal(false);
      triggerAlert('success', 'تم تعديل طريقة الدفع وتحديث الوردية');
      try { const result = await fetch('/api/shifts/active'); if (result.ok) { const data = await result.json(); if (data.activeShift) setActiveShift(data.activeShift); } } catch { /* Refresh on the next load if the connection is interrupted. */ }
    } catch {
      setSelectedReturnOrder(null);
      triggerAlert('error', 'تعذر التأكد من التعديل؛ افتح الفاتورة مجدداً للتحقق قبل المحاولة');
      void loadReturnOrders(returnSearchQuery, returnSearchDate);
    } finally { setSubmittingReturn(false); }
  };

  // Open shift submit
  const handleOpenShiftSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalCashierName = cashierName.trim() || user?.name || 'كاشير';

    try {
      const res = await fetch('/api/shifts/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user?.id,
          cashierName: finalCashierName,
          floatCash: parseFloat(floatCash) || 0,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        if (res.status === 400 && data.error === 'There is already an active shift running') {
          const activeRes = await fetch('/api/shifts/active');
          if (activeRes.ok) {
            const activeData = await activeRes.json();
            if (activeData.activeShift) {
              setActiveShift(activeData.activeShift);
              setShowOpenShift(false);
              triggerAlert('success', `تم استعادة الوردية المفتوحة الحالية (${activeData.activeShift.cashierName || 'كاشير'})`);
              return;
            }
          }
        }
        throw new Error(data.error || 'فشل فتح الوردية');
      }

      setActiveShift(data.shift);
      setSavedCashierNames((prev) => {
        if (!prev.some((c) => c.name === finalCashierName)) {
          return [...prev, { id: finalCashierName, name: finalCashierName }];
        }
        return prev;
      });
      setShowOpenShift(false);
      triggerAlert('success', `تم فتح الوردية بنجاح! أهلاً بك يا ${finalCashierName}`);
    } catch (caught: unknown) {
      console.warn('Failed to open shift online, falling back to offline shift:', caught);
      // Offline fallback: create local shift so cashier is never blocked from selling
      const offlineShift = {
        id: `offline-shift-${Date.now()}`,
        userId: user?.id || 'cashier',
        cashierName: finalCashierName,
        floatCash: parseFloat(floatCash) || 0,
        expectedCash: parseFloat(floatCash) || 0,
        expectedInstaPay: 0,
        expectedVisa: 0,
        expectedVodafoneCash: 0,
        expectedCashOut: 0,
        openedAt: new Date().toISOString(),
      };
      setActiveShift(offlineShift);
      setSavedCashierNames((prev) => {
        if (!prev.some((c) => c.name === finalCashierName)) {
          return [...prev, { id: finalCashierName, name: finalCashierName }];
        }
        return prev;
      });
      setShowOpenShift(false);
      triggerAlert('success', `تم فتح الوردية محلياً (وضع عدم الاتصال). أهلاً بك يا ${finalCashierName}`);
    }
  };

  // Register shift expense submit
  const handleExpenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShift) {
      triggerAlert('error', 'يجب أن تكون هناك وردية مفتوحة لتسجيل المصروف');
      return;
    }

    const amountNum = parseFloat(expenseAmount);
    if (!amountNum || amountNum <= 0) {
      triggerAlert('error', 'برجاء كتابة مبلغ صحيح للمصروف');
      return;
    }

    if (!expenseReason.trim()) {
      triggerAlert('error', 'برجاء كتابة سبب أو بيان المصروف');
      return;
    }

    try {
      const res = await fetch('/api/shifts/expenses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shiftId: activeShift.id,
          type: 'PAYOUT',
          amount: amountNum,
          reason: expenseReason.trim(),
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'فشل تسجيل المصروف');

      // Deduct from local activeShift expectedCash immediately
      setActiveShift({
        ...activeShift,
        expectedCash: (activeShift.expectedCash || 0) - amountNum,
        totalExpenses: (activeShift.totalExpenses || 0) + amountNum,
      });

      triggerAlert('success', `تم تسجيل مصروف بقيمة ${amountNum.toFixed(2)} ج.م (${expenseReason.trim()})`);
      setExpenseAmount('');
      setExpenseReason('');
      setShowExpenseModal(false);
    } catch (caught: unknown) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
      triggerAlert('error', err.message || 'خطأ في تسجيل المصروف');
    }
  };

  // Close shift submit
  const handleCloseShiftSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShift) return;

    try {
      await triggerSync();
      if (await offlineDB.salesOrders.where('syncStatus').equals('PENDING').count()) {
        throw new Error('لا يمكن إغلاق الوردية قبل مزامنة كل الفواتير المعلقة');
      }
      const res = await fetch('/api/shifts/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shiftId: activeShift.id,
          closedCash: parseFloat(closedCash) || 0,
          closedInstaPay: parseFloat(closedInstaPay) || 0,
          closedVisa: parseFloat(closedVisa) || 0,
          closedVodafoneCash: parseFloat(closedVodafoneCash) || 0,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const staleShiftError = data.error === 'الوردية غير موجودة أو تم تقفيلها بالفعل' || data.error === 'تم تقفيل الوردية بالفعل' || data.error === 'الوردية غير موجودة';
        if (res.status === 400 && staleShiftError) {
          const activeRes = await fetch('/api/shifts/active').catch(() => null);
          const activeData = activeRes?.ok ? await activeRes.json().catch(() => null) : null;
          if (activeData?.activeShift && activeData.activeShift.id !== activeShift.id) {
            setActiveShift(activeData.activeShift);
            throw new Error('تم تحديث بيانات الوردية المفتوحة الحالية؛ راجع الأرقام واضغط إغلاق الوردية مرة أخرى.');
          }
          setActiveShift(null);
          setShowCloseShift(false);
          triggerAlert('success', 'الوردية مغلقة بالفعل أو محلية بدون فواتير؛ يمكنك فتح وردية جديدة الآن.');
          router.push('/');
          return;
        }
        throw new Error(data.error || 'فشل إغلاق الوردية');
      }

      setActiveShift(null);
      setShowCloseShift(false);
      triggerAlert('success', 'تم تقفيل اليومية والوردية بنجاح!');
      router.push('/');
    } catch (caught: unknown) {
      const err = caught instanceof Error ? caught : new Error(String(caught));
      triggerAlert('error', err.message || 'خطأ في إغلاق الوردية');
    }
  };

  // Printable receipt helpers
  const getPaymentMethodArabic = (method: string) => {
    switch (method) {
      case 'VISA': return 'فيزا (Visa)';
      case 'INSTAPAY': return 'إنستا باي (InstaPay)';
      case 'VODAFONE_CASH': return 'فودافون كاش (Vodafone)';
      case 'CASH_OUT': return 'سحب كاش بالفيزا';
      case 'DEFERRED': return 'آجل على حساب العميل';
      case 'CASH':
      default: return 'نقدي (كاش)';
    }
  };

  const ReceiptLayout = ({ preview = false }: { preview?: boolean }) => {
    if (!receiptOrder) return null;

    return (
      <div className={`receipt-layout ${preview ? 'receipt-preview' : ''}`} dir="rtl">
        <div className="receipt-brand">
          <Image width={128} height={128} unoptimized loading="eager" src="/bon-logo.jpg" alt="BON el MOON" className="receipt-logo" />
          <div lang="en" dir="ltr">BON el MOON</div>
          <div lang="ar" dir="rtl">بن المون</div>
        </div>

        <div className="receipt-meta-grid">
          <div className="receipt-meta-wide"><span>رقم الفاتورة</span><strong className="receipt-number">{receiptOrder.receiptNumber}</strong></div>
          <div className="receipt-meta-cell"><span>تاريخ</span><strong>{new Date(receiptOrder.createdAt).toLocaleDateString()}</strong></div>
          <div className="receipt-meta-cell"><span>وقت</span><strong>{new Date(receiptOrder.createdAt).toLocaleTimeString()}</strong></div>
          <div className="receipt-meta-cell"><span>الكاشير</span><strong>{activeShift?.cashierName || user?.name}</strong></div>
          <div className="receipt-meta-cell"><span>طريقة الدفع</span><strong>{getPaymentMethodArabic(receiptOrder.paymentMethod)}</strong></div>
          {receiptOrder.paymentMethod === 'CASH_OUT' && <><div className="receipt-meta-cell"><span>الكاش المصروف</span><strong>{(receiptOrder.cashOutAmount || 0).toFixed(2)}</strong></div><div className="receipt-meta-cell"><span>العمولة</span><strong>{(receiptOrder.cashOutFee || 0).toFixed(2)}</strong></div></>}
          {receiptOrder.customerName && (
            <div className="receipt-meta-wide"><span>العميل</span><strong>{receiptOrder.customerName}</strong></div>
          )}
          <div className="receipt-meta-cell"><span>النوع</span><strong>{receiptOrder.orderType === 'DINE_IN' ? 'صالة' : 'تيك أواي'}</strong></div>
          <div className="receipt-meta-cell"><span>الترابيزة</span><strong>{receiptOrder.tableId ? (tables.find(t => t.id === receiptOrder.tableId)?.name || 'طاولة') : '-'}</strong></div>
        </div>

        <table className="receipt-items-table">
          <colgroup><col className="receipt-item-name" /><col className="receipt-item-price" /><col className="receipt-item-qty" /><col className="receipt-item-total" /></colgroup>
          <thead>
            <tr><th>الصنف</th><th>سعر</th><th>الكمية</th><th>إجمالي</th></tr>
          </thead>
          <tbody>
            {receiptOrder.items.map((item, idx) => {
              const itDetails = items.find(i => i.id === item.itemId);
              const additionsTotal = item.modifiers.reduce((sum, modifier) => sum + modifier.unitPriceImpact, 0);
              const baseUnitPrice = item.unitPrice - additionsTotal;

              return (
                <tr key={idx}>
                  <td>{itDetails?.name || 'صنف'}{item.comment && <span className="receipt-addition">{item.comment}</span>}{item.modifiers.length > 0 && <span className="receipt-addition">إضافة {additionsTotal.toFixed(2)}</span>}</td>
                  <td>{baseUnitPrice.toFixed(2)}</td>
                  <td>{item.qty} {itDetails?.stock?.unit === 'kg' ? 'كجم' : itDetails?.stock?.unit === 'g' ? 'جرام' : 'قطعة'}</td>
                  <td>{(item.qty * item.unitPrice).toFixed(2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <table className="receipt-totals-table">
          <tbody>
            <tr><th>الإجمالي:</th><td>{receiptOrder.subtotal.toFixed(2)}</td></tr>
            {receiptOrder.discount > 0 && (
              <tr className="receipt-discount">
                <th>الخصم {receiptOrder.discountReason ? `(${receiptOrder.discountReason})` : ''}:</th>
                <td>-{receiptOrder.discount.toFixed(2)}</td>
              </tr>
            )}
            <tr className="receipt-final-total"><th>المطلوب دفعه:</th><td>{receiptOrder.total.toFixed(2)}</td></tr>
            {receiptOrder.paymentMethod === 'DEFERRED' && <><tr><th>المدفوع الآن{receiptOrder.initialPayment ? ` (${getPaymentMethodArabic(receiptOrder.initialPayment.paymentMethod)})` : ''}:</th><td>{((receiptOrder.initialPayment?.amountCents || 0) / 100).toFixed(2)}</td></tr><tr><th>المتبقي آجل:</th><td>{(receiptOrder.total - (receiptOrder.initialPayment?.amountCents || 0) / 100).toFixed(2)}</td></tr></>}
          </tbody>
        </table>

        <div className="receipt-footer">
          {`طريقة الدفع: ${getPaymentMethodArabic(receiptOrder.paymentMethod)}`}<br />
          شكراً لزيارتكم!
        </div>
      </div>
    );
  };

  const BaristaKotLayout = ({ preview = false }: { preview?: boolean }) => {
    if (!receiptOrder) return null;
    const totalQtyCount = receiptOrder.items.reduce((sum, item) => sum + item.qty, 0);
    const tableName = receiptOrder.tableId ? (tables.find((t) => t.id === receiptOrder.tableId)?.name || 'طاولة') : null;
    const orderTypeLabel = receiptOrder.orderType === 'DINE_IN' ? `صالة${tableName ? ` - ${tableName}` : ''}` : 'تيك أواي';
    const cashierNameText = activeShift?.cashierName || user?.name || 'كاشير';
    const timeFormatted = new Date(receiptOrder.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    return (
      <div className={`kot-layout ${preview ? 'receipt-preview' : ''}`} dir="rtl">
        <div className="kot-box kot-order-num">{receiptOrder.receiptNumber}</div>
        <div className="kot-box kot-order-type">{orderTypeLabel}</div>
        <div className="kot-box kot-cashier">كاشير: {cashierNameText}</div>

        <table className="kot-table">
          <thead>
            <tr>
              <th className="kot-item-name-col">الصنف</th>
              <th className="kot-item-qty-col">الكمية</th>
            </tr>
          </thead>
          <tbody>
            {receiptOrder.items.map((item, idx) => {
              const itDetails = items.find((i) => i.id === item.itemId);
              return (
                <tr key={idx}>
                  <td className="kot-item-name-col">
                    {itDetails?.name || 'صنف'}
                    {item.modifiers.length > 0 && <span className="receipt-addition">إضافات: {item.modifiers.map(mod => modifiers.find(candidate => candidate.id === mod.modifierId)?.name || 'إضافة').join('، ')}</span>}
                    {item.comment && <span className="receipt-addition">ملاحظة: {item.comment}</span>}
                  </td>
                  <td className="kot-item-qty-col">{item.qty} {itDetails?.stock?.unit === 'kg' ? 'كجم' : itDetails?.stock?.unit === 'g' ? 'جرام' : ''}</td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <div className="kot-footer-grid">
          <div className="kot-footer-cell">{timeFormatted}</div>
          <div className="kot-footer-cell flex items-center justify-center gap-1">
            <span>عدد الأصناف</span>
            <strong className="mr-1">{totalQtyCount}</strong>
          </div>
        </div>
      </div>
    );
  };

  if (!mounted) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-[#0c0907] text-gray-200 text-right" dir="rtl">
        <RefreshCw className="w-8 h-8 animate-spin text-cyan-500" />
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-col h-screen bg-[#0c0907] text-gray-200 text-right no-print" dir="rtl">
        {/* 1. Header Navigation Bar */}
        <header className="h-16 shrink-0 bg-[#1c140f] border-b border-white/5 px-4 sm:px-6 flex items-center justify-between z-10 no-print">
          <div className="flex items-center gap-3">
            <div className="w-24 h-12 rounded-xl overflow-hidden relative border border-amber-500/20 shrink-0 bg-[#1c140f] shadow-md">
              <Image width={128} height={128} unoptimized loading="eager" src="/brand-color.jpeg" alt="بن المون" className="w-full h-full object-contain" />
            </div>
            <div className="hidden sm:block text-right">
              <h1 className="text-base font-bold text-white leading-tight">BON el MOON - نقطة البيع</h1>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 flex-row-reverse overflow-x-auto py-1">
            {loadingPOS && (
              <div className="shrink-0">
                <NeonBadge label="جاري تحديث البيانات..." />
              </div>
            )}
            <div className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] sm:text-xs font-semibold shrink-0 ${
              isOnline ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
            }`}>
              {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{isOnline ? 'أونلاين' : 'محلي (أوفلاين)'}</span>
            </div>

            {pendingCount > 0 && (
              <div role="status" className="shrink-0 rounded-lg bg-amber-500/15 px-2 py-1 text-xs font-bold text-amber-300" title="فواتير محفوظة محلياً وتنتظر المزامنة">
                {syncing ? 'جاري المزامنة' : 'فواتير معلقة'}: {pendingCount}
              </div>
            )}
            {syncError && <div role="alert" className="max-w-sm rounded-lg bg-rose-950 px-2 py-1 text-xs text-rose-200">{syncError} — الفاتورة محفوظة على الجهاز ولم تتم مزامنتها.</div>}

            {/* Returns Modal Button */}
            <button
              onClick={openReturnModal}
              className="px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-[10px] sm:text-xs font-semibold text-rose-400 border border-rose-500/20 transition-all shrink-0 flex items-center gap-1"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>مرتجع فاتورة</span>
            </button>

            {/* Expense Modal Button */}
            {activeShift && (
              <button
                onClick={() => setShowExpenseModal(true)}
                className="px-2.5 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 text-[10px] sm:text-xs font-semibold text-amber-400 border border-amber-500/20 transition-all shrink-0 flex items-center gap-1"
                title="تسجيل مصروف أو نثريات من الدرج"
              >
                <DollarSign className="w-3.5 h-3.5" />
                <span>تسجيل مصروف</span>
              </button>
            )}

            {/* Admin link */}
            {user?.role === 'ADMIN' && (
              <button 
                onClick={() => router.push('/admin')}
                className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-[10px] sm:text-xs font-semibold border border-white/5 transition-all text-white shrink-0"
              >
                شاشة الإدارة
              </button>
            )}

            {activeShift ? (
              <div className="flex items-center gap-2 shrink-0">
                {/* All payment methods expected counters */}
                <div className="flex items-center gap-1.5 bg-slate-900/90 border border-white/10 rounded-xl p-1 text-xs shadow-inner shrink-0">
                  <div className="flex items-center gap-1 text-emerald-400 font-bold bg-emerald-500/10 px-2 py-1 rounded-lg border border-emerald-500/20" title="الكاش المتوقع في الدرج">
                    <span className="text-[10px] text-emerald-300/80 font-normal">كاش:</span>
                    <span className="font-mono font-bold">{(activeShift.expectedCash || 0).toFixed(0)} ج</span>
                  </div>
                  <div className="flex items-center gap-1 text-cyan-400 font-bold bg-cyan-500/10 px-2 py-1 rounded-lg border border-cyan-500/20" title="إنستا باي المتوقع">
                    <span className="text-[10px] text-cyan-300/80 font-normal">إنستا:</span>
                    <span className="font-mono font-bold">{(activeShift.expectedInstaPay || 0).toFixed(0)} ج</span>
                  </div>
                  <div className="flex items-center gap-1 text-purple-400 font-bold bg-purple-500/10 px-2 py-1 rounded-lg border border-purple-500/20" title="الفيزا المتوقعة">
                    <span className="text-[10px] text-purple-300/80 font-normal">فيزا:</span>
                    <span className="font-mono font-bold">{(activeShift.expectedVisa || 0).toFixed(0)} ج</span>
                  </div>
                  <div className="flex items-center gap-1 text-amber-400 font-bold bg-amber-500/10 px-2 py-1 rounded-lg border border-amber-500/20" title="فودافون كاش المتوقع">
                    <span className="text-[10px] text-amber-300/80 font-normal">فودافون:</span>
                    <span className="font-mono font-bold">{(activeShift.expectedVodafoneCash || 0).toFixed(0)} ج</span>
                  </div>
                </div>

                <button 
                  onClick={() => setShowCloseShift(true)}
                  className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-[10px] sm:text-xs font-semibold text-rose-300 border border-rose-500/20 transition-all shrink-0 flex items-center gap-1"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>تقفيل الوردية</span>
                </button>
              </div>
            ) : (
              <button 
                onClick={() => setShowOpenShift(true)}
                className="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-orange-500 text-xs font-bold text-white shadow-lg transition-all animate-pulse"
              >
                فتح وردية جديدة
              </button>
            )}

            <button 
              onClick={() => { logout(); router.push('/'); }}
              className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white transition-all border border-white/5"
              title="تسجيل الخروج"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>

        <nav aria-label="التنقل في نقطة البيع" className="lg:hidden flex shrink-0 gap-2 p-2 bg-[#1c140f] border-b border-white/10">
          <button type="button" onClick={() => setMobileTab('menu')} aria-pressed={mobileTab === 'menu'} className={`flex-1 rounded-lg py-2 text-sm font-bold ${mobileTab === 'menu' ? 'bg-cyan-600 text-white' : 'bg-white/5 text-gray-300'}`}>المنيو والطاولات</button>
          <button type="button" onClick={() => setMobileTab('cart')} aria-pressed={mobileTab === 'cart'} className={`flex-1 rounded-lg py-2 text-sm font-bold ${mobileTab === 'cart' ? 'bg-cyan-600 text-white' : 'bg-white/5 text-gray-300'}`}>السلة ({cart?.items.reduce((sum, item) => sum + item.qty, 0) || 0})</button>
        </nav>

        {/* 2. Main POS Workspace */}
        <main className="flex-1 flex flex-col lg:flex-row overflow-hidden no-print">
          {/* Tables & Items Grid */}
          <section className={`flex-1 flex flex-col p-4 overflow-hidden gap-4 ${mobileTab === 'menu' ? 'flex' : 'hidden lg:flex'}`}>
            {/* Floor Plan */}
            <div className="glass-panel rounded-xl p-2 shrink-0 max-h-[25%] overflow-y-auto flex flex-col gap-1">
              <div className="flex items-center justify-between border-b border-white/5 pb-2 flex-row-reverse">
                <form onSubmit={e => { e.preventDefault(); handleBarcode(barcodeInput); setBarcodeInput(''); }} className="flex gap-2 mb-3" role="search">
                <input aria-label="باركود المنتج" value={barcodeInput} onChange={e => setBarcodeInput(e.target.value)} placeholder="امسح الباركود أو اكتبه هنا" autoComplete="off" dir="ltr" className="min-w-0 flex-1 rounded-xl border border-amber-500/40 bg-slate-950 px-3 py-2 text-sm text-white" />
                <button type="submit" className="rounded-xl bg-amber-600 px-4 py-2 text-sm font-bold text-white">إضافة بالباركود</button>
                <button type="button" onClick={() => void loadPOSData()} disabled={loadingPOS} className="rounded-xl border border-amber-500/40 px-3 py-2 text-xs text-amber-300 disabled:opacity-40">تحديث المنيو</button>
              </form>
              <div className="flex items-center gap-2">
                  <Users className="w-4 h-4 text-cyan-400" />
                  <h2 className="font-semibold text-sm text-white">صالات وترابيزات الصالة</h2>
                </div>
                <button 
                  onClick={() => { if (!ensureActiveShift()) return; if (useAppStore.getState().activeTableId !== null) { setCart(null); setActiveTableId(null); } }}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold border transition-all ${
                    !activeTableId ? 'bg-cyan-500/20 text-cyan-400 border-cyan-500/30' : 'bg-white/5 text-gray-400 border-white/5 hover:bg-white/10'
                  }`}
                >
                  <ShoppingBag className="w-3.5 h-3.5" />
                  <span>تيك أواي / سفري</span>
                </button>
              </div>

              <div className="flex gap-2 justify-start overflow-x-auto pb-1">
                {halls.map((hall) => (
                  <button
                    key={hall.id}
                    onClick={() => setActiveHallId(hall.id)}
                    className={`px-3 py-1 rounded-lg text-xs font-medium border transition-all ${
                      activeHallId === hall.id ? 'bg-purple-500/20 text-purple-300 border-purple-500/30' : 'bg-white/5 text-gray-400 border-transparent hover:bg-white/10'
                    }`}
                  >
                    {hall.name}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-4 sm:grid-cols-6 lg:grid-cols-8 gap-1 max-h-[72px] overflow-y-auto pl-1">
                {tables
                  .filter((t) => t.hallId === activeHallId)
                  .sort((a, b) => { const isEleven = (name: string) => /(?:table|تيبول|ترابيزة|طاولة)\s*11(?:\s*\(bar\))?$/i.test(name.trim()); return Number(isEleven(a.name)) - Number(isEleven(b.name)) || a.name.localeCompare(b.name, undefined, { numeric: true }); })
                  .map((table) => (
                    <button
                      key={table.id}
                      onClick={() => { if (!ensureActiveShift()) return; if (useAppStore.getState().activeTableId !== table.id) { setCart(null); setActiveTableId(table.id); } }}
                      className={`flex flex-col items-center justify-center p-2 rounded-lg text-xs font-medium border transition-all h-[38px] ${
                        activeTableId === table.id
                          ? 'bg-cyan-500/20 text-cyan-400 border-cyan-500/40 shadow-md'
                          : table.status === 'OCCUPIED'
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/20 hover:bg-amber-500/20'
                          : 'bg-white/5 text-gray-300 border-white/5 hover:bg-white/10'
                      }`}
                    >
                      <span>{table.name}</span>
                      <span className="text-[9px] opacity-75">{table.status === 'OCCUPIED' ? 'مشغولة' : 'فاضية'}</span>
                    </button>
                  ))}
              </div>
            </div>

            {/* Menu Items Grid */}
            <div className="flex-1 glass-panel rounded-xl p-4 flex flex-col gap-4 overflow-hidden">
              <div className="grid grid-cols-3 sm:grid-cols-6 xl:grid-cols-7 gap-1 border-b border-white/5 pb-2 max-h-[20%] overflow-y-auto shrink-0">
                {loadingPOS && categories.length === 0 ? (
                  <div className="flex items-center gap-2 py-1 px-3 text-xs text-cyan-300/80 animate-pulse">
                    <Database className="w-3.5 h-3.5 text-cyan-400 animate-spin" />
                    <span>جاري تحميل الأقسام...</span>
                  </div>
                ) : (
                  categories.map((cat) => (
                    <button
                      key={cat.id}
                      draggable
                      onDragStart={() => { draggedCategory.current = cat.id; }}
                      onDragOver={event => event.preventDefault()}
                      onDrop={event => { event.preventDefault(); const from = categories.findIndex(c => c.id === draggedCategory.current); const to = categories.findIndex(c => c.id === cat.id); if (from < 0 || to < 0 || from === to) return; const ordered = [...categories]; const [moved] = ordered.splice(from, 1); ordered.splice(to, 0, moved); setCategories(ordered); localStorage.setItem('bon_category_order', JSON.stringify(ordered.map(c => c.id))); draggedCategory.current = null; }}
                      onClick={() => { setSelectedCategoryId(cat.id); setMenuSearch(''); }}
                      className={`min-w-0 px-1 py-1.5 rounded-xl text-xs font-semibold border truncate transition-all ${
                        selectedCategoryId === cat.id ? 'bg-cyan-500/20 text-cyan-400 border-cyan-500/30' : 'bg-white/5 text-gray-400 border-transparent hover:bg-white/10'
                      }`}
                    >
                      {cat.name}
                    </button>
                  ))
                )}
              </div>

              <div className="text-xs text-amber-300">{items.filter(item => item.stock && (item.stock.quantity <= 0 || item.stock.quantity < item.stock.minimum)).length > 0 && `تنبيه: ${items.filter(item => item.stock && (item.stock.quantity <= 0 || item.stock.quantity < item.stock.minimum)).length} أصناف تحت حد النواقص عند آخر تحديث`}</div>
              <div className="flex items-center gap-3"><input aria-label="بحث في القسم" value={menuSearch} onChange={event => setMenuSearch(event.target.value)} placeholder="ابحث عن صنف في القسم" className="flex-1 rounded-lg bg-slate-950 border border-white/10 px-3 py-2 text-sm" /><span className="text-xs text-gray-300">عدد أصناف القسم: {items.filter(item => item.categoryId === selectedCategoryId).length}</span></div>
              <div className="flex-1 overflow-y-auto pl-1">
                {loadingPOS && items.length === 0 ? (
                  <div className="h-full flex items-center justify-center">
                    <NeonSpinner label="جاري تحميل منيو BON el MOON..." subLabel="لحظات وتصبح قائمة المشروبات والمأكولات جاهزة" />
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3">
                    {(selectedCategoryId ? orderCategoryItems(selectedCategoryId) : [])
                      .filter((i) => i.name.toLocaleLowerCase('ar').includes(menuSearch.trim().toLocaleLowerCase('ar')))
                      .map((item) => (
                        <div key={item.id} className="flex flex-col gap-1" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (draggedItem.current) moveItem(draggedItem.current, item.id); draggedItem.current = null; }}>
                        <button
                          onClick={() => handleItemClick(item)}
                          className="glass-panel-hover flex flex-col justify-between p-3.5 rounded-xl text-right bg-slate-900/40 border border-white/5 min-h-[95px] cursor-pointer hover:border-cyan-500/30"
                        >
                          <span className="font-semibold text-xs text-white line-clamp-2">{item.name}</span>
                          {item.stock && <div className={`text-[10px] ${(item.stock.quantity <= 0 || item.stock.quantity < item.stock.minimum) ? "text-rose-400" : "text-gray-400"}`}>
                            {item.stock.recipeOnly && <span className="block">الرصيد المسجل: {item.stock.recordedQuantity == null ? 'غير مسجل' : `${item.stock.recordedQuantity} ${({ unit: "قطعة", kg: "كجم", g: "جرام" } as Record<string, string>)[item.stock.unit] || item.stock.unit}`} (لا يخصم)</span>}
                            <span className="block">{item.stock.recipeOnly ? 'المتاح من المكونات المشتركة' : 'الرصيد الجاهز عند آخر تحديث'}: {item.stock.quantity} {({ unit: "قطعة", kg: "كجم", g: "جرام" } as Record<string, string>)[item.stock.unit] || item.stock.unit}</span>
                            {item.stock.preparableQuantity !== undefined && <span className="block text-gray-400">المتاح للتحضير من المكونات المشتركة: {item.stock.preparableQuantity} {({ unit: "قطعة", kg: "كجم", g: "جرام" } as Record<string, string>)[item.stock.unit] || item.stock.unit}</span>}
                            {item.stock.missingIngredients && item.stock.missingIngredients.length > 0 && <span className="block text-amber-300">خامات رصيدها صفر: {item.stock.missingIngredients.join('، ')}</span>}
                          </div>}
                          <div className="flex items-center justify-between w-full mt-2 flex-row-reverse">
                            <span className="text-cyan-400 font-bold text-xs">EGP {item.price.toFixed(2)}</span>
                            <PlusCircle className="w-4 h-4 text-cyan-400/80" />
                          </div>
                        </button>
                        <button type="button" onClick={(event) => handleOpenModifiers(event, item)} className="text-xs rounded-lg border border-white/10 p-1.5 text-cyan-300 hover:bg-white/10">إضافات وملاحظة</button>
                        <div className="flex gap-1 text-[10px] text-gray-300"><button type="button" draggable onDragStart={event => { draggedItem.current = item.id; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id); }} onDragEnd={() => { draggedItem.current = null; }} className="flex-1 rounded border border-white/10 p-1 cursor-grab" aria-label={`اسحب لترتيب ${item.name}`}>اسحب للترتيب</button><button type="button" aria-label={`تقديم ${item.name}`} onClick={() => { if (!selectedCategoryId) return; const ordered = orderCategoryItems(selectedCategoryId); const index = ordered.findIndex(i => i.id === item.id); if (index > 0) moveItem(item.id, ordered[index - 1].id); }} className="rounded border border-white/10 px-2">→</button><button type="button" aria-label={`تأخير ${item.name}`} onClick={() => { if (!selectedCategoryId) return; const ordered = orderCategoryItems(selectedCategoryId); const index = ordered.findIndex(i => i.id === item.id); if (index >= 0 && index < ordered.length - 1) moveItem(item.id, ordered[index + 1].id); }} className="rounded border border-white/10 px-2">←</button></div>
                        </div>
                      ))}
                    {!loadingPOS && items.filter((i) => i.categoryId === selectedCategoryId && i.name.toLocaleLowerCase('ar').includes(menuSearch.trim().toLocaleLowerCase('ar'))).length === 0 && (
                      <div className="col-span-full py-16 text-center text-gray-500 text-xs">
                        لا توجد أصناف في هذا القسم حالياً
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Right Side: Active Cart & Multi-Payment Checkout Panel */}
          <section className={`w-full lg:w-[400px] xl:w-[440px] bg-[#1c140f] lg:border-r border-white/5 flex flex-col overflow-hidden shrink-0 ${mobileTab === 'cart' ? 'flex' : 'hidden lg:flex'}`}>
            <div className="p-3.5 border-b border-white/5 flex items-center justify-between shrink-0 flex-row-reverse">
              <div className="flex items-center gap-2">
                <ShoppingBag className="w-4 h-4 text-purple-400" />
                <h3 className="font-semibold text-xs text-white">
                  {cart?.orderType === 'DINE_IN' ? `فاتورة ${cart.tableName}` : 'فاتورة التيك أواي'}
                </h3>
              </div>
              <button 
                onClick={handleClearCart}
                disabled={!cart || cart.items.length === 0}
                className="text-xs text-gray-400 hover:text-rose-400 disabled:opacity-50 transition-all flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>مسح الكل</span>
              </button>
            </div>

            {/* Customer Picker & Auto Discount */}
            {/* 1. Customer Selector Top Bar */}
            {selectedCustomerId ? (
              <div className="p-2.5 border-b border-white/5 bg-gradient-to-r from-purple-950/40 to-cyan-950/40 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-full bg-purple-500/20 border border-purple-500/30 flex items-center justify-center text-purple-300 text-xs shrink-0">
                    👤
                  </div>
                  <div className="text-right">
                    <span className="text-xs font-bold text-white block leading-tight">
                      {customers.find(c => c.id === selectedCustomerId)?.name}
                    </span>
                    <span className="text-[10px] text-purple-300">
                      فئة {getCustomerTypeLabel(customers.find(c => c.id === selectedCustomerId)?.type || '')} | خصم الفاتورة {cart?.discountRate || 0}%
                    </span>
                    {customers.find(c => c.id === selectedCustomerId)?.notes && <span className="block text-[10px] text-amber-200">ملاحظة داخلية: {customers.find(c => c.id === selectedCustomerId)?.notes}</span>}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleSelectCustomer('')}
                  className="px-2 py-1 bg-white/5 hover:bg-rose-500/20 text-gray-400 hover:text-rose-300 border border-white/5 rounded-lg text-[10px] transition-all shrink-0"
                  title="إلغاء اختيار العميل"
                >
                  ✕ إلغاء
                </button>
              </div>
            ) : (
              <div className="p-3 border-b border-white/5 bg-slate-900/40 flex items-center gap-2">
                <div className="flex-1">
                  <select
                    value={selectedCustomerId}
                    onChange={(e) => handleSelectCustomer(e.target.value)}
                    className="w-full bg-slate-900 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-cyan-500 text-right"
                  >
                    <option value="">👤 اختيار عميل مسجل (خصم تلقائي)...</option>
                    {[...customers].sort((a, b) => a.name.localeCompare(b.name, 'ar')).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({getCustomerTypeLabel(c.type)} - خصم {c.discountRate}%)
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddCustomerModal(true)}
                  className="p-1.5 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-400 border border-cyan-500/20 rounded-lg transition-all"
                  title="إضافة عميل جديد"
                >
                  <UserPlus className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Cart Items List */}
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
              {cart && cart.items.length > 0 ? (
                cart.items.map((item) => (
                  <div key={item.id} className="p-2 bg-slate-900/60 border border-white/5 rounded-xl flex flex-col gap-1">
                    <div className="flex items-start justify-between gap-2 flex-row-reverse text-right">
                      <div>
                        <h4 className="font-medium text-xs text-white leading-tight">{item.name}</h4>
                        {item.modifiers.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1 justify-start">
                            {item.modifiers.map((m, idx) => (
                              <span key={idx} className="text-[9px] px-1 py-0.5 rounded bg-cyan-500/10 text-cyan-400 border border-cyan-500/15">
                                +{m.name}
                              </span>
                            ))}
                          </div>
                        )}
                        {item.comment && <p className="text-[10px] text-amber-300 mt-0.5">{item.comment}</p>}
                      </div>
                      <span className="font-bold text-xs text-cyan-400 shrink-0">
                        EGP {item.totalPrice.toFixed(2)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between border-t border-white/5 pt-1.5 flex-row-reverse">
                      <span className="text-[10px] text-gray-400">EGP {item.unitPrice.toFixed(2)} / {items.find(product => product.id === item.itemId)?.stock?.unit === 'kg' ? 'كجم' : items.find(product => product.id === item.itemId)?.stock?.unit === 'g' ? 'جرام' : 'واحد'}</span>
                      <div className="flex items-center gap-2 flex-row-reverse">
                        <button onClick={() => handleUpdateQty(item.id, 1)} className="p-1 rounded bg-white/5 hover:bg-white/10 text-gray-300"><Plus className="w-3 h-3" /></button>
                        <span className="text-xs font-bold text-white w-4 text-center">{item.qty}</span>
                        <button onClick={() => handleUpdateQty(item.id, -1)} className="p-1 rounded bg-white/5 hover:bg-white/10 text-gray-300"><Minus className="w-3 h-3" /></button>
                        <button onClick={() => handleRemoveItem(item.id)} className="mr-1 text-gray-500 hover:text-rose-400"><Trash2 className="w-3 h-3" /></button>
                      </div>
                    </div>
                    {item.customerFixedPrice && <span className="text-[10px] text-cyan-300">سعر ثابت للعميل — لا يطبق عليه خصم الفاتورة</span>}
                    <details><summary className="cursor-pointer text-[10px] text-amber-300">خصم الصنف {(item.discountRate || 0) > 0 ? `(${item.discountRate}%)` : ''}</summary><label className="flex items-center justify-between gap-2 text-[10px] text-amber-300">خصم الصنف %
                      <input disabled={item.customerFixedPrice} type="number" min="0" max="100" step="any" value={item.discountRate || ''} onChange={e => handleItemDiscount(item.id, e.target.value)} className="w-20 bg-slate-900 border border-white/10 rounded-lg p-1 text-white" placeholder="0" />
                    </label>
                    <label className="flex items-center justify-between gap-2 text-[10px] text-amber-300">أو خصم الصنف بالجنيه
                      <input disabled={item.customerFixedPrice} type="number" min="0" max={item.qty * item.unitPrice} step="1" value={Number(((item.qty * item.unitPrice * (item.discountRate || 0) / 100) || 0).toFixed(2))} onChange={e => { const gross = item.qty * item.unitPrice; const amount = Number(e.target.value); if (gross > 0 && Number.isInteger(amount) && amount >= 0 && amount <= gross) handleItemDiscount(item.id, String(amount / gross * 100)); }} className="w-20 bg-slate-900 border border-white/10 rounded-lg p-1 text-white" />
                    </label></details>
                  </div>
                ))
              ) : (
                <div className="h-full flex flex-col items-center justify-center text-center text-gray-500 gap-2 mt-12">
                  <Coffee className="w-10 h-10 stroke-1 opacity-40 animate-float" />
                  <p className="text-xs">الفاتورة فاضية حالياً</p>
                </div>
              )}
            </div>

            {/* Pricing, Discounts & Payment Selection Section */}
            <div className="p-2 border-t border-white/5 bg-[#0c0907] shrink-0 space-y-1.5">
              <details className="rounded-lg border border-white/10 px-2 py-1 text-xs">
                <summary className="cursor-pointer text-amber-300 font-semibold">خصم الفاتورة: {cart?.discountRate || 0}% {cart && cart.discount > 0 ? `— EGP ${cart.discount.toFixed(2)}` : ''} — تعديل</summary>
              <div className="flex items-center gap-2 text-xs text-amber-300 mt-1">
                <label htmlFor="invoice-discount-mode">طريقة خصم الفاتورة</label>
                <select id="invoice-discount-mode" value={discountMode} onChange={e => setDiscountMode(e.target.value as 'percent' | 'amount')} className="bg-slate-900 rounded p-1 text-white"><option value="percent">نسبة %</option><option value="amount">مبلغ جنيه</option></select>
                {discountMode === 'amount' && <input aria-label="مبلغ خصم الفاتورة" type="number" min="0" max={cart?.items.filter(line => !line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) || 0} step="1" className="w-24 bg-slate-900 rounded p-1 text-white" value={cart?.discountRate ? Math.round(cart.items.filter(line => !line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) * cart.discountRate) / 100 : ''} onChange={e => { const base = cart?.items.filter(line => !line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) || 0; const amount = Number(e.target.value); if (base > 0 && Number.isInteger(amount) && amount >= 0 && amount <= base) handleDiscountChange(String(amount / base * 100)); }} placeholder="جنيه" />}
              </div>
              {discountMode === 'amount' && <label className="flex items-center gap-2 text-xs text-amber-300">أو السعر المطلوب بعد الخصم
                <input aria-label="السعر المطلوب بعد الخصم" type="number" min={cart?.items.filter(line => line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) || 0} max={cart?.items.reduce((sum, line) => sum + line.totalPrice, 0) || 0} step="0.01" className="w-24 bg-slate-900 rounded p-1 text-white" value={cart?.total || ''} onChange={e => { const base = cart?.items.filter(line => !line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) || 0; const fixed = cart?.items.filter(line => line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0) || 0; const price = Number(e.target.value); if (base > 0 && Number.isFinite(price) && price >= fixed && price <= fixed + base) handleDiscountChange(String((base + fixed - price) / base * 100)); }} />
              </label>}
              {/* Discount selection */}
              {selectedCustomerId ? (
                <div className="p-1 bg-purple-500/10 border border-purple-500/20 rounded-xl flex items-center justify-between text-xs flex-row-reverse">
                  <label className="text-purple-200 font-medium" htmlFor="customer-invoice-discount">خصم هذه الفاتورة %</label>
                  <input id="customer-invoice-discount" type="number" min="0" max="100" step="any" value={discountVal} onChange={(e) => handleDiscountChange(e.target.value)} className="w-20 bg-slate-900 border border-white/10 rounded-lg px-2 py-1.5 text-white text-right" />
                  <span className="font-mono text-purple-300">EGP {cart?.discount.toFixed(2) || '0.00'}</span>
                </div>
              ) : (
                <div className="grid grid-cols-12 gap-2">
                  <div className="col-span-4">
                    <input
                      type="number"
                      value={discountVal}
                      onChange={(e) => handleDiscountChange(e.target.value)}
                      className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white placeholder-gray-500 text-right focus:border-cyan-500 focus:outline-none font-mono"
                      placeholder="خصم %"
                      min="0"
                      max="100"
                    />
                  </div>
                  <div className="col-span-8">
                    <input aria-label="بحث أسباب الخصم" value={discountReasonSearch} onChange={e => setDiscountReasonSearch(e.target.value)} placeholder="بحث أسباب الخصم" className="mb-1 w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1 text-xs text-white" />
                    <select
                      value={discountReason}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDiscountReason(val);
                        if (!val) {
                          handleDiscountChange('0');
                          return;
                        }
                        const foundReason = discountReasons.find((r) => r.reason === val);
                        if (foundReason && foundReason.rate !== null && foundReason.rate !== undefined) {
                          handleDiscountChange(String(foundReason.rate));
                        }
                      }}
                      className="w-full bg-slate-900 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white focus:outline-none focus:border-cyan-500 text-right"
                    >
                      <option value="">سبب الخصم...</option>
                      {[...discountReasons].filter(dr => dr.reason === discountReason || dr.reason.toLocaleLowerCase('ar').includes(discountReasonSearch.trim().toLocaleLowerCase('ar'))).sort((a,b) => a.reason.localeCompare(b.reason, 'ar')).map((dr) => (
                        <option key={dr.id} value={dr.reason}>
                          {dr.reason} {dr.rate ? `(${dr.rate}%)` : ''}
                        </option>
                      ))}
                      <option value="خصم مباشر">خصم مباشر</option>
                    </select>
                  </div>
                  <button type="button" onClick={() => void addDiscountReason()} className="col-span-12 text-amber-300 text-xs underline text-right">+ إضافة جهة أو سبب خصم</button>
                </div>
              )}

              </details>

              {/* Price Calculations */}
              <div className="space-y-0.5 border-b border-white/5 pb-1">
                <div className="flex justify-between text-xs text-gray-400 flex-row-reverse">
                  <span>الإجمالي قبل الخصم</span>
                  <span>EGP {cart?.subtotal.toFixed(2) || '0.00'}</span>
                </div>
                {cart && cart.discount > 0 && (
                  <div className="flex justify-between text-xs text-rose-400 flex-row-reverse">
                    <span>إجمالي خصم الأصناف والفاتورة {discountReason ? `- ${discountReason}` : ''}</span>
                    <span>-EGP {cart.discount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm font-bold text-white pt-1 flex-row-reverse">
                  <span>المطلوب دفعه</span>
                  <span className="text-cyan-400 text-base">EGP {payableAmount.toFixed(2)}</span>
                </div>
              </div>

              {/* Payment Methods Grid */}
              <div className="space-y-0.5">
                <label className="text-[10px] font-semibold tracking-wider text-gray-400 block text-right">
                  طريقة الدفع (المحددة تظهر بالفاتورة)
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  <button type="button" onClick={() => setPaymentMethod('DEFERRED')} className={`rounded-lg border px-1 py-1.5 text-[11px] font-semibold ${paymentMethod === 'DEFERRED' ? 'bg-amber-500/20 border-amber-500 text-amber-200' : 'bg-slate-900 border-white/5 text-gray-400'}`}>آجل على العميل</button>
                  <button
                    type="button"
                    onClick={() => setPaymentMethod('CASH')}
                    className={`flex items-center justify-center gap-1 px-1 py-1.5 rounded-lg border text-[11px] font-semibold transition-all ${
                      paymentMethod === 'CASH'
                        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                        : 'bg-slate-900 border-white/5 text-gray-400 hover:text-white'
                    }`}
                  >
                    <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
                    <span>نقدي (كاش)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPaymentMethod('VISA')}
                    className={`flex items-center justify-center gap-1 px-1 py-1.5 rounded-lg border text-[11px] font-semibold transition-all ${
                      paymentMethod === 'VISA'
                        ? 'bg-blue-500/20 text-blue-300 border-blue-500/40'
                        : 'bg-slate-900 border-white/5 text-gray-400 hover:text-white'
                    }`}
                  >
                    <CreditCard className="w-3.5 h-3.5 text-blue-400" />
                    <span>فيزا (Visa)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPaymentMethod('INSTAPAY')}
                    className={`flex items-center justify-center gap-1 px-1 py-1.5 rounded-lg border text-[11px] font-semibold transition-all ${
                      paymentMethod === 'INSTAPAY'
                        ? 'bg-purple-500/20 text-purple-300 border-purple-500/40'
                        : 'bg-slate-900 border-white/5 text-gray-400 hover:text-white'
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 text-purple-400" />
                    <span>إنستا باي</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPaymentMethod('VODAFONE_CASH')}
                    className={`flex items-center justify-center gap-1 px-1 py-1.5 rounded-lg border text-[11px] font-semibold transition-all ${
                      paymentMethod === 'VODAFONE_CASH'
                        ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                        : 'bg-slate-900 border-white/5 text-gray-400 hover:text-white'
                    }`}
                  >
                    <Smartphone className="w-3.5 h-3.5 text-rose-400" />
                    <span>فودافون كاش</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (cart?.items.length) { triggerAlert('error', 'الكاش آوت عملية منفصلة؛ أفرغ السلة أولاً'); return; }
                      setPaymentMethod('CASH_OUT');
                    }}
                    className={`flex items-center justify-center gap-1 px-1 py-1.5 rounded-lg border text-[11px] font-semibold transition-all ${
                      paymentMethod === 'CASH_OUT'
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                        : 'bg-slate-900 border-white/5 text-gray-400 hover:text-white'
                    }`}
                  >
                    <Wallet className="w-3.5 h-3.5 text-amber-400" />
                    <span>كاش آوت</span>
                  </button>
                </div>

                {paymentMethod === 'DEFERRED' && <div className="p-2 rounded-lg border border-amber-500/30 space-y-1.5"><label className="text-xs text-amber-200 block">المدفوع الآن (اختياري)<input aria-label="الدفعة الأولى" type="number" min="0" step="0.01" value={initialCreditAmount} onChange={e => setInitialCreditAmount(e.target.value)} placeholder="0" className="block w-full rounded bg-slate-900 border border-white/10 p-1.5 text-white" /></label><label className="text-xs text-gray-300 block">طريقة دفع المبلغ الآن<select aria-label="طريقة الدفعة الأولى" value={initialCreditMethod} onChange={e => setInitialCreditMethod(e.target.value as typeof initialCreditMethod)} className="block w-full rounded bg-slate-900 border border-white/10 p-1.5 text-white"><option value="CASH">كاش</option><option value="VISA">فيزا</option><option value="INSTAPAY">إنستا باي</option><option value="VODAFONE_CASH">فودافون كاش</option></select></label><p className="text-xs text-amber-200">المتبقي آجل: {Math.max(0, (cart?.total || 0) - (Number(initialCreditAmount) || 0)).toFixed(2)} ج</p></div>}

                {paymentMethod === 'CASH_OUT' && (
                  <div className="p-2.5 bg-amber-500/10 border border-amber-500/20 rounded-lg space-y-2">
                    <p className="text-[11px] text-amber-300">سحب نقدية وإعطاء العميل كاش مقابل السحب بالفيزا</p>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-gray-400 block">المبلغ المطلوب سحبه كاش</label>
                        <input
                          type="number"
                          value={cashOutAmount}
                          onChange={(e) => setCashOutAmount(e.target.value)}
                          className="w-full bg-slate-900 border border-white/10 rounded px-2 py-1 text-xs text-white text-right"
                          placeholder="مثال: 500"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-gray-400 block">رسوم / عمولة السحب</label>
                        <input
                          type="number"
                          value={cashOutFee}
                          onChange={(e) => setCashOutFee(e.target.value)}
                          className="w-full bg-slate-900 border border-white/10 rounded px-2 py-1 text-xs text-white text-right"
                          placeholder="0.00"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Complete checkout button */}
              <button
                onClick={() => setShowPaymentConfirm(true)}
                disabled={!cart || (paymentMethod === 'CASH_OUT' ? (!cashOutValid || cart.items.length > 0) : cart.items.length === 0)}
                className="w-full py-2 bg-gradient-to-r from-cyan-500 to-purple-600 hover:from-cyan-600 hover:to-purple-700 text-white font-bold rounded-xl shadow-md transition-all disabled:opacity-50 text-sm flex items-center justify-center gap-2 flex-row-reverse"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>{`تأكيد وتقفيل الحساب (EGP ${payableAmount.toFixed(2)})`}</span>
              </button>
            </div>
          </section>
        </main>

        {showModifiersModal && activeItemForMod && (
          <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={() => setShowModifiersModal(false)}>
            <div className="w-full max-w-md glass-panel rounded-2xl p-6 space-y-4" onClick={(event) => event.stopPropagation()}>
              <h3 className="font-bold text-white">إضافات وملاحظة: {activeItemForMod.name}</h3>
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {modifiers.map(modifier => (
                  <label key={modifier.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={selectedMods.includes(modifier.id)} onChange={(event) => setSelectedMods(current => event.target.checked ? [...current, modifier.id] : current.filter(id => id !== modifier.id))} />
                    <span>{modifier.name} (+{modifier.priceImpact.toFixed(2)} ج)</span>
                  </label>
                ))}
              </div>
              <label className="block text-sm">ملاحظة على الصنف
                <input value={itemComment} onChange={(event) => setItemComment(event.target.value)} className="mt-1 w-full rounded-lg bg-slate-900 p-2 text-white" />
              </label>
              <div className="flex gap-2">
                <button type="button" onClick={confirmModifiers} className="flex-1 rounded-lg bg-cyan-600 p-2 font-bold text-white">إضافة للسلة</button>
                <button type="button" onClick={() => setShowModifiersModal(false)} className="rounded-lg bg-white/10 p-2">إلغاء</button>
              </div>
            </div>
          </div>
        )}

        {/* Quick Add Customer Modal */}
        {showAddCustomerModal && (
          <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 backdrop-blur-sm" onClick={() => setShowAddCustomerModal(false)}>
            <div className="w-full max-w-md glass-panel rounded-2xl p-6 relative text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => setShowAddCustomerModal(false)} className="absolute top-4 left-4 text-gray-400 hover:text-white"><X className="w-5 h-5" /></button>
              <h3 className="text-lg font-bold text-white mb-2">إضافة عميل جديد</h3>
              <form onSubmit={handleQuickAddCustomer} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1">اسم العميل / الجهة</label>
                  <input required type="text" value={newCustName} onChange={(e) => setNewCustName(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right" placeholder="مثال: د. أحمد / شركة النور" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1">رقم الهاتف (اختياري)</label>
                  <input type="text" value={newCustPhone} onChange={(e) => setNewCustPhone(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right" placeholder="01xxxxxxxxx" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1">فئة العميل</label>
                    <select value={newCustType} onChange={(e) => setNewCustType(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right">
                      <option value="INDIVIDUAL">زبون مميز</option>
                      <option value="WHOLESALE">جملة</option>
                      <option value="COMPANY">شركة / مؤسسة</option>
                      <option value="HOSPITAL">مستشفى / أطباء</option>
                      <option value="CAFE">كافيه / مطعم</option>
                      {[...new Set(customers.map(c => c.type))].filter(type => !['INDIVIDUAL','WHOLESALE','COMPANY','HOSPITAL','CAFE','OTHER'].includes(type)).sort((a,b) => a.localeCompare(b,'ar')).map(type => <option key={type} value={type}>{type}</option>)}
                      <option value="OTHER">أخرى</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1">نسبة خصم العميل (%)</label>
                    <input type="number" min="0" max="100" step="any" value={newCustDiscount} onChange={(e) => setNewCustDiscount(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right" placeholder="مثال: 15" />
                  </div>
                </div>
                {newCustType === 'OTHER' && <input aria-label="فئة عميل جديدة" value={customCustType} onChange={e => setCustomCustType(e.target.value)} placeholder="اسم الفئة الجديدة" className="w-full bg-slate-900 border border-white/10 rounded-xl p-2 text-xs text-white" />}
                <label className="block text-xs text-gray-300">ملاحظات داخلية (لا تظهر في الفاتورة)<textarea value={newCustNotes} onChange={e => setNewCustNotes(e.target.value)} className="mt-1 w-full bg-slate-900 border border-white/10 rounded-xl p-2 text-xs text-white" /></label>
                <button type="submit" disabled={savingCustomer} className="w-full py-2.5 mt-2 bg-gradient-to-r from-cyan-500 to-purple-600 text-white font-bold rounded-xl text-xs">
                  {savingCustomer ? 'جاري الحفظ...' : 'حفظ وتطبيق الخصم'}
                </button>
              </form>
            </div>
          </div>
        )}

        {/* Returns / Refund Modal */}
        {showReturnModal && (
          <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm" onClick={() => setShowReturnModal(false)}>
            <div className="w-full max-w-2xl glass-panel rounded-2xl p-6 relative text-right max-h-[85vh] overflow-y-auto" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => setShowReturnModal(false)} className="absolute top-4 left-4 text-gray-400 hover:text-white"><X className="w-5 h-5" /></button>
              <h3 className="text-lg font-bold text-white mb-1 flex items-center gap-2">
                <RotateCcw className="w-5 h-5 text-rose-400" />
                <span>تعديل الفاتورة أو تسجيل مرتجع</span>
              </h3>
              <p className="text-xs text-gray-400 mb-4">ابحث في فواتير كل الأيام برقم الإيصال أو العميل أو الصنف، أو اختر تاريخ الفاتورة.</p>

              {!selectedReturnOrder ? (
                <div className="space-y-3">
                  <form className="space-y-2" onSubmit={e => { e.preventDefault(); void loadReturnOrders(returnSearchQuery, returnSearchDate); }}><div className="relative">
                    <Search className="w-4 h-4 text-gray-400 absolute right-3 top-2.5" />
                    <input
                      type="text"
                      value={returnSearchQuery}
                      onChange={(e) => setReturnSearchQuery(e.target.value)}
                      className="w-full bg-slate-900 border border-white/10 rounded-xl pr-9 pl-4 py-2 text-xs text-white text-right"
                      placeholder="رقم الإيصال أو اسم العميل أو الصنف"
                    />
                  </div><div className="flex gap-2"><label className="text-xs text-gray-300 flex-1">تاريخ الفاتورة<input aria-label="تاريخ الفاتورة" type="date" value={returnSearchDate} onChange={e => setReturnSearchDate(e.target.value)} className="block w-full bg-slate-900 border border-white/10 rounded-lg p-2 text-white" /></label><button type="submit" disabled={loadingReturnOrders} className="self-end rounded-lg bg-cyan-700 px-4 py-2 text-xs text-white disabled:opacity-50">بحث</button><button type="button" onClick={() => { setReturnSearchQuery(''); setReturnSearchDate(''); void loadReturnOrders('', ''); }} className="self-end rounded-lg bg-white/10 px-3 py-2 text-xs text-white">كل الأيام</button></div></form>
                  {returnOrdersError && <p role="alert" className="text-xs text-rose-400">{returnOrdersError}</p>}
                  {!loadingReturnOrders && !returnOrdersError && recentCompletedOrders.length === 0 && <p className="text-xs text-gray-400">لا توجد فواتير متاحة للمرتجع مطابقة للبحث.</p>}

                  <div className="space-y-2 max-h-[300px] overflow-y-auto">
                    {recentCompletedOrders.map((ord) => (
                        <div
                          key={ord.id}
                          onClick={() => { setReturnQuantities({}); setReturnRestock(ord.items.every(line => Array.isArray(line.stockSnapshot))); setCorrectPaymentMethod(['CASH', 'VISA', 'INSTAPAY', 'VODAFONE_CASH'].includes(ord.paymentMethod) ? ord.paymentMethod as typeof correctPaymentMethod : 'CASH'); setCorrectionPaidAmount(''); setSelectedReturnOrder(ord); }}
                          className="p-3 bg-slate-900/60 hover:bg-white/5 border border-white/5 rounded-xl flex items-center justify-between cursor-pointer transition-all flex-row-reverse"
                        >
                          <div className="text-right">
                            <span className="font-bold text-xs text-white">{ord.receiptNumber}</span>
                            <span className="text-[10px] text-gray-400 block">{new Date(ord.createdAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })} - {getPaymentMethodArabic(ord.paymentMethod)} {ord.customer?.name || ord.customerName ? `— ${ord.customer?.name || ord.customerName}` : ''}</span>
                          </div>
                          <span className="text-cyan-400 font-bold text-xs">EGP {ord.total.toFixed(2)}</span>
                        </div>
                      ))}
                  </div>
                  {returnNextCursor && <button type="button" disabled={loadingReturnOrders} onClick={() => void loadReturnOrders(returnAppliedSearch.query, returnAppliedSearch.date, returnNextCursor)} className="w-full rounded-lg border border-cyan-500/40 p-2 text-xs text-cyan-300 disabled:opacity-50">عرض فواتير أقدم</button>}
                  {loadingReturnOrders && <p className="text-xs text-gray-400">جاري تحميل الفواتير...</p>}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="p-3 bg-white/5 border border-white/10 rounded-xl flex justify-between items-center flex-row-reverse">
                    <div>
                      <span className="font-bold text-sm text-white">إيصال: {selectedReturnOrder.receiptNumber}</span>
                      <span className="text-xs text-gray-400 block">الإجمالي: EGP {selectedReturnOrder.total.toFixed(2)}</span>
                    </div>
                    <button onClick={() => setSelectedReturnOrder(null)} className="text-xs text-cyan-400 underline">تغيير الفاتورة</button>
                  </div>

                  {(!activeShift || selectedReturnOrder.shiftId !== activeShift.id || selectedReturnOrder.returns.length > 0) && <p role="status" className="rounded-lg bg-amber-900/30 p-2 text-xs text-amber-200">تعديل الصنف أو طريقة الدفع متاح في وردية الفاتورة وهي مفتوحة وقبل تسجيل مرتجع. لسداد الآجل استخدم «تسجيل السداد» من سجل الفواتير.</p>}

                  <div>
                    <p className="text-xs text-gray-300 mb-2">حدد كمية كل صنف تريد إرجاعه (الكيلو يُكتب بالكيلو، مثل 0.25).</p>
                    {selectedReturnOrder.items.map(line => {
                      let prior = 0; let ambiguous = false;
                      try { prior = returnedByLine(selectedReturnOrder.items, selectedReturnOrder.returns.flatMap(ret => ret.items)).get(line.id) || 0; } catch { ambiguous = true; }
                      const remaining = Math.max(0, line.qty - prior);
                      const details = line.modifiers.map(mod => mod.modifier?.name).filter(Boolean).join('، ');
                      return <label key={line.id} className="flex justify-between items-center gap-3 mb-2 text-xs text-white">{line.item.name}{details ? ` (+ ${details})` : ''} — {line.totalPrice.toFixed(2)} ج (المتبقي {ambiguous ? 'غير محدد' : remaining})<input disabled={ambiguous} type="number" min="0" max={remaining} step="any" value={returnQuantities[line.id] || ''} onChange={e => setReturnQuantities(current => ({ ...current, [line.id]: e.target.value }))} className="w-24 bg-slate-900 border border-white/10 rounded-lg p-2 text-white" /></label>;
                    })}
                  </div>

                  <div className="rounded-xl border border-cyan-500/30 p-3 space-y-2">
                    <p className="text-xs text-cyan-300">تصحيح صنف أو كمية أو سعر بعد التأكيد (قبل المرتجعات وفي نفس الوردية)</p>
                    <select aria-label="السطر المراد تصحيحه" value={correctionLineId} onChange={e => { const nextId = e.target.value; setCorrectionLineId(nextId); const ln = selectedReturnOrder.items.find(item => item.id === nextId); if (ln) { setCorrectionQty(String(ln.qty)); if (!replacementItemId) setReplacementItemId(ln.itemId); setCorrectionUnitPrice(String(ln.unitPrice)); } }} className="w-full rounded-lg bg-slate-900 p-2 text-xs text-white"><option value="">اختر السطر</option>{selectedReturnOrder.items.map(line => <option key={line.id} value={line.id}>{line.item.name} — {line.qty} — {line.totalPrice.toFixed(2)} ج {line.modifiers.map(mod => mod.modifier?.name).filter(Boolean).join('، ')}</option>)}</select>
                    <select aria-label="الصنف البديل" value={replacementItemId} onChange={e => { const nextRepId = e.target.value; setReplacementItemId(nextRepId); const rep = items.find(i => i.id === nextRepId); if (rep) setCorrectionUnitPrice(String(rep.price)); }} className="w-full rounded-lg bg-slate-900 p-2 text-xs text-white"><option value="">اختر الصنف البديل (أو نفس الصنف لتعديل السعر/الكمية)</option>{[...items].sort((a,b) => a.name.localeCompare(b.name, 'ar')).map(item => <option key={item.id} value={item.id}>{item.name} — {item.price.toFixed(2)} ج</option>)}</select>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="text-[11px] text-gray-300">الكمية (كجم أو قطعة)<input type="number" min="0.001" step="any" value={correctionQty} onChange={e => setCorrectionQty(e.target.value)} placeholder="الكمية" className="mt-1 w-full rounded-lg bg-slate-900 border border-white/10 p-2 text-xs text-white font-mono" /></label>
                      <label className="text-[11px] text-gray-300">سعر الوحدة (ج/كجم أو قطعة)<input type="number" min="0" step="0.01" value={correctionUnitPrice} onChange={e => setCorrectionUnitPrice(e.target.value)} placeholder="سعر الوحدة" className="mt-1 w-full rounded-lg bg-slate-900 border border-white/10 p-2 text-xs text-white font-mono" /></label>
                      <label className="text-[11px] text-amber-200">أو اكتب إجمالي السطر الجديد (ج)<input type="number" min="0" step="0.01" value={(() => { const ln = selectedReturnOrder.items.find(item => item.id === correctionLineId); const q = correctionQty.trim() ? Number(correctionQty) : (ln?.qty || 0); const u = correctionUnitPrice.trim() ? Number(correctionUnitPrice) : 0; return q > 0 && correctionUnitPrice.trim() !== '' ? String(Math.round(u * q * 100) / 100) : ''; })()} onChange={e => { const ln = selectedReturnOrder.items.find(item => item.id === correctionLineId); const q = correctionQty.trim() ? Number(correctionQty) : (ln?.qty || 0); const totalVal = Number(e.target.value); if (q > 0 && Number.isFinite(totalVal) && totalVal >= 0 && e.target.value !== '') { setCorrectionUnitPrice(String(Math.round((totalVal / q) * 10000) / 10000)); } else if (e.target.value === '') { setCorrectionUnitPrice(''); } }} placeholder="مثال: 400" className="mt-1 w-full rounded-lg bg-slate-900 border border-amber-500/40 p-2 text-xs text-amber-200 font-mono" /></label>
                    </div>
                    {selectedReturnOrder.returns.length > 0 && (
                      <p className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-2 text-[11px] text-rose-200">
                        تم تسجيل مرتجع على هذه الفاتورة بالفعل، لذلك التصحيح غير متاح هنا. لتسجيل صنف بديل أو فرق سعر أضفه في فاتورة جديدة على الكاشير.
                      </p>
                    )}
                    {(() => {
                      const line = selectedReturnOrder.items.find(item => item.id === correctionLineId);
                      const replacement = items.find(item => item.id === replacementItemId);
                      if (!line || !replacement) return null;
                      const unitLabel = Number.isInteger(Number(correctionQty || line.qty)) ? 'قطعة/وحدة' : 'كجم';
                      const q = correctionQty.trim() ? Number(correctionQty) : line.qty;
                      const uPrice = correctionUnitPrice.trim() ? Number(correctionUnitPrice) : replacement.price;
                      if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(uPrice) || uPrice < 0) return null;
                      const estNew = Math.round(uPrice * q * 100) / 100;
                      const diff = Math.round((estNew - line.totalPrice) * 100) / 100;
                      return (
                        <div className="rounded-lg border border-cyan-500/30 bg-slate-900/70 p-2 text-[11px] text-gray-200 space-y-1">
                          <div>{replacement.name} — الكمية: <strong className="text-white font-mono">{q}</strong> {unitLabel} × <strong className="text-white font-mono">{uPrice.toFixed(2)} ج</strong> = <strong className="text-cyan-300 font-mono">{estNew.toFixed(2)} ج</strong></div>
                          <div>الفرق عن السطر الأصلي ({line.totalPrice.toFixed(2)} ج): <strong className={`font-mono ${diff > 0 ? 'text-amber-300' : diff < 0 ? 'text-emerald-300' : 'text-gray-300'}`}>{diff > 0 ? `تحصيل +${diff.toFixed(2)} ج` : diff < 0 ? `رد ${Math.abs(diff).toFixed(2)} ج` : 'لا يوجد فرق'}</strong></div>
                        </div>
                      );
                    })()}
                    <button type="button" disabled={submittingReturn || !correctionLineId || !replacementItemId || !activeShift || selectedReturnOrder.shiftId !== activeShift.id || selectedReturnOrder.returns.length > 0} onClick={() => void handleCorrectOrder()} className="rounded-lg bg-cyan-700 px-3 py-2 text-xs text-white disabled:opacity-40">مراجعة فرق السعر وتصحيح السطر</button>
                  </div>

                  <div className="rounded-xl border border-amber-500/30 p-3 space-y-2">
                    <p className="text-xs text-amber-300">تصحيح طريقة الدفع (فواتير الوردية المفتوحة قبل المرتجعات)</p>
                    <p className="text-xs text-gray-300">المسجل: {getPaymentMethodArabic(selectedReturnOrder.paymentMethod)}. التصحيح يعدّل التسجيل ولا ينقل أموالاً. للتحويل لآجل يلزم عميل مسجل على الفاتورة.</p>
                    <select aria-label="طريقة الدفع الصحيحة" value={correctPaymentMethod} onChange={e => setCorrectPaymentMethod(e.target.value as typeof correctPaymentMethod)} className="w-full rounded-lg bg-slate-900 p-2 text-xs text-white"><option value="CASH">كاش</option><option value="VISA">فيزا</option><option value="INSTAPAY">إنستا باي</option><option value="VODAFONE_CASH">فودافون كاش</option><option value="DEFERRED">جزء مدفوع والباقي آجل</option></select>
                    {correctPaymentMethod === 'DEFERRED' && <label className="block text-xs text-amber-200">المبلغ المدفوع فعلياً بطريقة الدفع الأصلية<input aria-label="المدفوع قبل الآجل" type="number" min="0" step="0.01" value={correctionPaidAmount} onChange={e => setCorrectionPaidAmount(e.target.value)} className="mt-1 w-full rounded-lg bg-slate-900 p-2 text-white" /><span>المتبقي آجل: {Math.max(0, selectedReturnOrder.total - (Number(correctionPaidAmount) || 0)).toFixed(2)} ج</span></label>}
                    <button type="button" disabled={submittingReturn || !activeShift || selectedReturnOrder.shiftId !== activeShift.id || selectedReturnOrder.returns.length > 0 || !['CASH','VISA','INSTAPAY','VODAFONE_CASH'].includes(selectedReturnOrder.paymentMethod) || correctPaymentMethod === selectedReturnOrder.paymentMethod} onClick={() => void handleCorrectPayment()} className="rounded-lg bg-amber-700 px-3 py-2 text-xs text-white disabled:opacity-40">تصحيح طريقة الدفع</button>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-gray-300 mb-1">سبب الإرجاع</label>
                    <select value={returnReason} onChange={(e) => setReturnReason(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl p-2 text-xs text-white text-right">
                      <option value="طلب العميل">طلب العميل</option>
                      <option value="خطأ في الطلب">خطأ في الطلب</option>
                      <option value="جودة المنتج">ملاحظة على جودة المنتج</option>
                      <option value="تأخر الطلب">تأخر في التقديم</option>
                      <option value="أخرى">أسباب أخرى</option>
                    </select>
                  </div>

                  {selectedReturnOrder.items.some(line => !Array.isArray(line.stockSnapshot)) && <p className="rounded-lg border border-amber-500/40 bg-amber-950/30 p-2 text-xs text-amber-200">فاتورة قديمة: سجل الخامات المخصومة غير متاح. يمكن إتمام المرتجع بدون إعادة المخزون آلياً، ثم مراجعة الكميات يدوياً.</p>}
                  <div className="flex items-center gap-2">
                    <input type="checkbox" id="restock" disabled={selectedReturnOrder.items.some(line => !Array.isArray(line.stockSnapshot))} checked={returnRestock} onChange={(e) => setReturnRestock(e.target.checked)} className="rounded" />
                    <label htmlFor="restock" className="text-xs text-gray-300">إعادة الخامات والمكونات للمخزن</label>
                  </div>
                  {selectedReturnOrder.paymentMethod === 'DEFERRED' && <label className="block text-xs text-amber-300">لو قيمة المرتجع أكبر من الدين المتبقي، رد الفرق بطريقة:
                    <select value={creditReturnMethod} onChange={e => setCreditReturnMethod(e.target.value as typeof creditReturnMethod)} className="w-full bg-slate-900 rounded p-2 text-white"><option value="CASH">كاش</option><option value="VISA">فيزا</option><option value="INSTAPAY">إنستا باي</option><option value="VODAFONE_CASH">فودافون كاش</option></select>
                  </label>}

                  <p className="text-xs text-amber-300">{(() => {
                    let gross = 0;
                    let allReturned = true;
                    let previous: Map<string, number>;
                    try { previous = returnedByLine(selectedReturnOrder.items, selectedReturnOrder.returns.flatMap(ret => ret.items)); } catch { return 'يوجد مرتجع قديم غير محدد السطر؛ يلزم مراجعته.'; }
                    for (const line of selectedReturnOrder.items) {
                      const qty = Number(returnQuantities[line.id] || 0);
                      if (Math.abs((previous.get(line.id) || 0) + qty - line.qty) >= 1e-7) allReturned = false;
                      gross += line.totalPrice * qty / line.qty;
                    }
                    const remaining = selectedReturnOrder.total - (selectedReturnOrder.returnedAmount || 0);
                    const lineTotal = selectedReturnOrder.items.reduce((sum, item) => sum + item.totalPrice, 0);
                    const amount = allReturned ? remaining : Math.min(remaining, Math.round(gross / lineTotal * selectedReturnOrder.total * 100) / 100);
                    const safeAmount = Number.isFinite(amount) ? Math.max(0, amount) : 0;
                    if (selectedReturnOrder.paymentMethod === 'DEFERRED') {
                      const paid = selectedReturnOrder.creditPayments.reduce((sum, payment) => sum + payment.amountCents, 0) / 100;
                      const debt = Math.max(0, remaining - paid);
                      const cashRefund = Math.max(0, safeAmount - debt);
                      return `قيمة المرتجع ${safeAmount.toFixed(2)} ج — تخفيض الدين ${Math.min(safeAmount, debt).toFixed(2)} ج — رد للعميل ${cashRefund.toFixed(2)} ج`;
                    }
                    return `قيمة المرتجع بعد الخصم: EGP ${safeAmount.toFixed(2)}`;
                  })()}</p>

                  <div className="grid grid-cols-2 gap-3 pt-2">
                    <button onClick={() => setSelectedReturnOrder(null)} className="py-2.5 border border-white/10 text-white rounded-xl text-xs">إلغاء</button>
                    <button disabled={submittingReturn} onClick={handleProcessReturn} className="py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl text-xs">
                      {submittingReturn ? 'جاري تنفيذ العملية...' : 'تأكيد إرجاع الأصناف المحددة'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Payment Confirm Modal */}
        {showPaymentConfirm && cart && (
          <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 backdrop-blur-sm" onClick={() => setShowPaymentConfirm(false)}>
            <div className="w-full max-w-sm glass-panel rounded-2xl p-6 text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-lg font-bold text-white">تأكيد الدفع وتقفيل الفاتورة</h3>
              <div className="my-4 p-3.5 rounded-xl bg-white/5 border border-white/10 space-y-2">
                <div className="flex justify-between text-xs text-gray-300 flex-row-reverse">
                  <span>المبلغ المطلوب</span>
                  <span className="font-bold text-cyan-400 text-sm">EGP {payableAmount.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-xs text-gray-300 flex-row-reverse">
                  <span>طريقة الدفع</span>
                  <span className="font-bold text-white">{getPaymentMethodArabic(paymentMethod)}</span>
                </div>
                {paymentMethod === 'DEFERRED' && <div className="text-xs text-amber-200">المدفوع الآن: {(Number(initialCreditAmount) || 0).toFixed(2)} ج — المتبقي آجل: {Math.max(0, cart.total - (Number(initialCreditAmount) || 0)).toFixed(2)} ج</div>}
                {selectedCustomerId && (
                  <div className="flex justify-between text-xs text-gray-300 flex-row-reverse">
                    <span>العميل</span>
                    <span className="font-semibold text-purple-300">{customers.find(c => c.id === selectedCustomerId)?.name}</span>
                  </div>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <button type="button" onClick={() => setShowPaymentConfirm(false)} className="py-2.5 border border-white/10 text-white rounded-xl text-xs">رجوع</button>
                <button type="button" onClick={() => { setShowPaymentConfirm(false); void handleCompleteOrder(false); }} className="py-2.5 bg-emerald-700 text-white font-bold rounded-xl text-xs">تأكيد</button>
                <button type="button" onClick={() => { setShowPaymentConfirm(false); void handleCompleteOrder(true); }} className="py-2.5 bg-gradient-to-r from-cyan-500 to-purple-600 text-white font-bold rounded-xl text-xs">
                  تأكيد وطباعة
                </button>
              </div>
            </div>
          </div>
        )}

        {/* RECEIPT PRINTING PREVIEW MODAL */}
        {showPrintModal && receiptOrder && (
          <div className="fixed inset-0 z-45 bg-black/85 flex items-center justify-center p-4 backdrop-blur-sm no-print" onClick={() => { setShowPrintModal(false); setReceiptOrder(null); }}>
            <div className="w-full max-w-sm glass-panel rounded-2xl p-6 relative text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => { setShowPrintModal(false); setReceiptOrder(null); }} className="absolute top-4 left-4 text-gray-400 hover:text-white"><X className="w-5 h-5" /></button>
              <h3 className="text-base font-bold text-white mb-2 flex items-center gap-2 flex-row-reverse">
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                <span>تم الدفع ومعاينة الفاتورة</span>
              </h3>
              
              <div className="p-3 bg-white text-black font-mono rounded-lg shadow-inner max-h-[350px] overflow-y-auto">
                {ReceiptLayout({ preview: true })}
                {receiptOrder.paymentMethod !== 'CASH_OUT' && <>
                  <div className="kot-divider text-gray-500 my-3 border-t-2 border-dashed border-gray-400 pt-2 text-[10px] text-center font-bold">- - - بون البار / المطبخ - - -</div>
                  {BaristaKotLayout({ preview: true })}
                </>}
              </div>

              <p className="mt-3 text-xs text-amber-300">في نافذة الطباعة اختَر XP-80C من خانة الطابعة أو الوجهة بدل «حفظ كملف PDF». تقدر تعيد المحاولة من هنا.</p>
              <div className="grid grid-cols-2 gap-3 mt-4">
                <button onClick={() => { setShowPrintModal(false); setReceiptOrder(null); }} className="py-2.5 border border-white/10 text-white rounded-xl text-xs">قفل</button>
                <button onClick={() => window.print()} className="py-2.5 bg-gradient-to-r from-cyan-500 to-purple-600 text-white font-bold rounded-xl text-xs flex items-center justify-center gap-1">
                  <Printer className="w-4 h-4" />
                  <span>طباعة مجدداً</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* OPEN SHIFT DIALOG */}
        {showOpenShift && (
          <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm no-print" onClick={() => setShowOpenShift(false)}>
            <div className="w-full max-w-md glass-panel rounded-2xl p-6 relative text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => setShowOpenShift(false)} className="absolute top-4 left-4 text-gray-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
              <h3 className="text-xl font-bold text-white mb-1 flex items-center gap-2">
                <Coffee className="w-5 h-5 text-amber-400" />
                <span>فتح وردية جديدة</span>
              </h3>
              <p className="text-xs text-gray-400 mb-4">أدخل اسم الكاشير ومبلغ العهدة / الفكة الافتتاحية في الدرج لبدء البيع</p>

              <form onSubmit={handleOpenShiftSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1">اسم الكاشير المسؤول *</label>
                  <input
                    required
                    type="text"
                    value={cashierName}
                    onChange={(e) => setCashierName(e.target.value)}
                    placeholder={user?.name || "اكتب اسم الكاشير"}
                    className="w-full bg-slate-900 border border-white/10 rounded-xl py-2.5 px-3 text-white text-xs text-right placeholder-gray-500 focus:border-cyan-500"
                  />

                  {/* Quick Select Saved Cashier Names */}
                  {savedCashierNames.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <span className="text-[10px] text-gray-400 w-full">أسماء سريعة:</span>
                      {savedCashierNames.map((cn) => (
                        <button
                          key={cn.id}
                          type="button"
                          onClick={() => setCashierName(cn.name)}
                          className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-cyan-500/20 text-gray-300 hover:text-cyan-300 border border-white/10 text-xs transition-all active:scale-95"
                        >
                          {cn.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1">مبلغ العهدة الافتتاحي في الدرج (Float Cash)</label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={floatCash}
                    onChange={(e) => setFloatCash(e.target.value)}
                    placeholder="0.00 (الفكة في الدرج)"
                    className="w-full bg-slate-900 border border-white/10 rounded-xl py-2.5 px-3 text-white text-xs text-right placeholder-gray-500 focus:border-cyan-500 font-mono"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowOpenShift(false)}
                    className="py-2.5 border border-white/10 text-white rounded-xl text-xs hover:bg-white/5"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    className="py-2.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white font-bold rounded-xl text-xs shadow-lg shadow-amber-500/20"
                  >
                    بدء الوردية والبيع
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* EXPENSE MODAL */}
        {showExpenseModal && (
          <div className="fixed inset-0 z-40 bg-black/75 flex items-center justify-center p-4 backdrop-blur-sm no-print" onClick={() => setShowExpenseModal(false)}>
            <div className="w-full max-w-md glass-panel rounded-2xl p-6 relative text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => setShowExpenseModal(false)} className="absolute top-4 left-4 text-gray-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
              <div className="flex items-center gap-2.5 mb-1">
                <div className="w-9 h-9 rounded-xl bg-amber-500/15 flex items-center justify-center text-amber-400 border border-amber-500/20 shadow-sm">
                  <DollarSign className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">تسجيل مصروف من الدرج (نثريات)</h3>
                  <p className="text-[11px] text-gray-400">يُخصم تلقائياً من الكاش المتوقع بالدرج في الوردية الحالية.</p>
                </div>
              </div>

              <form onSubmit={handleExpenseSubmit} className="space-y-4 mt-4">
                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1.5">مبلغ المصروف (ج.م) *</label>
                  <input
                    type="number"
                    step="any"
                    min="0.01"
                    required
                    autoFocus
                    value={expenseAmount}
                    onChange={(e) => setExpenseAmount(e.target.value)}
                    className="w-full bg-slate-900 border border-white/10 rounded-xl py-2.5 px-3 text-white text-base text-right font-mono focus:border-amber-500 placeholder-gray-600"
                    placeholder="0.00"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-300 mb-1.5">سبب / بيان المصروف *</label>
                  <input
                    type="text"
                    required
                    value={expenseReason}
                    onChange={(e) => setExpenseReason(e.target.value)}
                    className="w-full bg-slate-900 border border-white/10 rounded-xl py-2.5 px-3 text-white text-xs text-right focus:border-amber-500 placeholder-gray-600"
                    placeholder="مثال: شراء ليمون، أدوات نظافة، صيانة..."
                  />
                  {/* Quick suggestion tags */}
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {['شراء خامات طارئة', 'أدوات نظافة', 'صيانة سريعة', 'ضيافة وبوفيه', 'إكراميات ونثريات'].map((tag) => (
                      <button
                        type="button"
                        key={tag}
                        onClick={() => setExpenseReason(tag)}
                        className="text-[10px] bg-white/5 hover:bg-amber-500/20 text-gray-300 hover:text-amber-300 border border-white/10 px-2 py-0.5 rounded-md transition-all"
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowExpenseModal(false)}
                    className="py-2.5 border border-white/10 text-white rounded-xl text-xs hover:bg-white/5 transition-all"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    className="py-2.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white font-bold rounded-xl text-xs shadow-lg shadow-amber-500/20 transition-all"
                  >
                    تأكيد تسجيل المصروف
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* CLOSE SHIFT DIALOG */}
        {showCloseShift && (
          <div className="fixed inset-0 z-40 bg-black/75 flex items-center justify-center p-4 backdrop-blur-sm no-print" onClick={() => setShowCloseShift(false)}>
            <div className="w-full max-w-lg glass-panel rounded-2xl p-6 relative text-right" dir="rtl" onClick={(e) => e.stopPropagation()}>
              <button onClick={() => setShowCloseShift(false)} className="absolute top-4 left-4 text-gray-400 hover:text-white"><X className="w-5 h-5" /></button>
              <h3 className="text-xl font-bold text-white mb-1">تسوية وإغلاق الوردية</h3>
              <p className="text-xs text-gray-400 mb-4">اكتب المبالغ الفعلية لمطابقة الحسابات ومقارنتها بالمتوقع.</p>

              {/* Expected Totals Card */}
              <div className="bg-slate-900/80 border border-white/10 rounded-xl p-3.5 mb-4">
                <div className="flex items-center justify-between mb-2.5">
                  <span className="text-xs font-bold text-gray-200">المبالغ المتوقعة المسجلة بالسيستم:</span>
                  <button
                    type="button"
                    onClick={handleAutoFillExpected}
                    className="text-[11px] text-cyan-400 hover:text-cyan-300 bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/20 px-2.5 py-1 rounded-lg font-semibold transition-all"
                  >
                    ملء المتوقع تلقائياً
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                  <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-lg p-2">
                    <span className="block text-[10px] text-emerald-300 mb-0.5">الكاش المتوقع بالدرج</span>
                    <strong className="text-emerald-400 text-sm font-bold font-mono">{(activeShift?.expectedCash || 0).toFixed(2)} ج</strong>
                  </div>
                  <div className="bg-cyan-500/10 border border-cyan-500/20 rounded-lg p-2">
                    <span className="block text-[10px] text-cyan-300 mb-0.5">إنستا باي المتوقع</span>
                    <strong className="text-cyan-400 text-sm font-bold font-mono">{(activeShift?.expectedInstaPay || 0).toFixed(2)} ج</strong>
                  </div>
                  <div className="bg-purple-500/10 border border-purple-500/20 rounded-lg p-2">
                    <span className="block text-[10px] text-purple-300 mb-0.5">الفيزا المتوقعة</span>
                    <strong className="text-purple-400 text-sm font-bold font-mono">{(activeShift?.expectedVisa || 0).toFixed(2)} ج</strong>
                  </div>
                  <div className="bg-amber-500/10 border border-amber-500/20 rounded-lg p-2">
                    <span className="block text-[10px] text-amber-300 mb-0.5">فودافون كاش</span>
                    <strong className="text-amber-400 text-sm font-bold font-mono">{(activeShift?.expectedVodafoneCash || 0).toFixed(2)} ج</strong>
                  </div>
                </div>
                {activeShift && (
                  <p className="mt-2.5 text-[11px] text-center text-gray-300 font-mono">
                    عُهدة: {(activeShift.floatCash || 0).toFixed(2)} • مصروفات مخصومة: <strong className="text-rose-400">-{(activeShift.totalExpenses || 0).toFixed(2)} ج</strong>{(activeShift.cashRefunds || 0) > 0 ? ` • مرتجع كاش: -${(activeShift.cashRefunds || 0).toFixed(2)} ج` : ''}{(activeShift.cashCreditCollections || 0) > 0 ? ` • تحصيل آجل: +${(activeShift.cashCreditCollections || 0).toFixed(2)} ج` : ''}
                  </p>
                )}
              </div>

              <form onSubmit={handleCloseShiftSubmit} className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-semibold text-gray-300">الكاش الفعلي في الدرج</label>
                      <span className="text-[10px] text-emerald-400 font-mono font-semibold">{(activeShift?.expectedCash || 0).toFixed(0)} ج</span>
                    </div>
                    <input type="number" step="any" required value={closedCash} onChange={(e) => setClosedCash(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right font-mono" placeholder="0.00" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-semibold text-gray-300">الفيزا الفعلية</label>
                      <span className="text-[10px] text-purple-400 font-mono font-semibold">{(activeShift?.expectedVisa || 0).toFixed(0)} ج</span>
                    </div>
                    <input type="number" step="any" value={closedVisa} onChange={(e) => setClosedVisa(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right font-mono" placeholder="0.00" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-semibold text-gray-300">إنستا باي الفعلي</label>
                      <span className="text-[10px] text-cyan-400 font-mono font-semibold">{(activeShift?.expectedInstaPay || 0).toFixed(0)} ج</span>
                    </div>
                    <input type="number" step="any" value={closedInstaPay} onChange={(e) => setClosedInstaPay(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right font-mono" placeholder="0.00" />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-semibold text-gray-300">فودافون كاش الفعلي</label>
                      <span className="text-[10px] text-amber-400 font-mono font-semibold">{(activeShift?.expectedVodafoneCash || 0).toFixed(0)} ج</span>
                    </div>
                    <input type="number" step="any" value={closedVodafoneCash} onChange={(e) => setClosedVodafoneCash(e.target.value)} className="w-full bg-slate-900 border border-white/10 rounded-xl py-2 px-3 text-white text-xs text-right font-mono" placeholder="0.00" />
                  </div>
                </div>

                <button type="submit" className="w-full py-3 mt-3 bg-gradient-to-r from-rose-500 to-rose-600 hover:from-rose-600 hover:to-rose-700 text-white font-bold rounded-xl text-xs shadow-lg shadow-rose-500/20 transition-all">
                  تأكيد تسوية وإغلاق الوردية
                </button>
              </form>
            </div>
          </div>
        )}

        {weightEntry && (() => {
          const stockUnit = weightEntry.item.stock?.unit === 'g' ? 'g' : 'kg';
          const modifierPrice = weightEntry.modifiers.reduce((sum, mod) => sum + mod.priceImpact, 0);
          const fixed = customers.find(c => c.id === selectedCustomerId)?.itemPrices?.find(p => p.itemId === weightEntry.item.id);
          const effectivePrice = fixed ? fixed.price + modifierPrice : (weightEntry.item.price + modifierPrice) * (1 - (cart?.discountRate || 0) / 100);
          const quantity = weightMode === 'price' ? weightFromPrice(weightValue, effectivePrice) : parseWeightInput(weightValue, stockUnit);
          return <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 no-print" dir="rtl"><div className="w-full max-w-md rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-4"><h3 className="font-bold text-white">إضافة {weightEntry.item.name}</h3><div className="flex gap-2"><button type="button" onClick={() => { setWeightMode('weight'); setWeightValue(''); }} className={`rounded-lg px-3 py-2 text-xs ${weightMode === 'weight' ? 'bg-cyan-700' : 'bg-white/10'}`}>إدخال الوزن</button><button type="button" onClick={() => { setWeightMode('price'); setWeightValue(''); }} className={`rounded-lg px-3 py-2 text-xs ${weightMode === 'price' ? 'bg-cyan-700' : 'bg-white/10'}`}>إدخال السعر</button></div><label className="block text-xs text-gray-200">{weightMode === 'price' ? 'السعر المطلوب بالجنيه بعد الخصم' : `الوزن (${stockUnit === 'kg' ? 'كيلوجرام' : 'جرام'})`}<input autoFocus type="text" inputMode="decimal" value={weightValue} onChange={e => setWeightValue(e.target.value)} placeholder={weightMode === 'price' ? 'مثال: 125' : 'مثال: 0.25 كيلو أو 250 جرام'} className="mt-1 w-full rounded-lg bg-slate-950 border border-white/10 p-3 text-white" /></label>{quantity !== null && <p className="text-cyan-200 text-sm">الوزن: {quantity} {stockUnit === 'kg' ? 'كجم' : 'جرام'} — السعر بعد التقريب: {(quantity * effectivePrice).toFixed(2)} ج</p>}<div className="flex gap-2"><button type="button" onClick={() => { if (quantity === null) { triggerAlert('error', 'أدخل وزنًا أو سعرًا صحيحًا أكبر من صفر.'); return; } void addItemToCartDirectly(weightEntry.item, weightEntry.modifiers, undefined, weightEntry.comment, quantity); setWeightEntry(null); }} className="rounded-lg bg-cyan-700 px-4 py-2 text-sm">إضافة للفاتورة</button><button type="button" onClick={() => setWeightEntry(null)} className="rounded-lg bg-white/10 px-4 py-2 text-sm">إلغاء</button></div></div></div>;
        })()}

        {/* Alert Banner */}
        {alertMsg && (
          <div dir="rtl" className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-50 w-[calc(100vw-2rem)] max-w-xl p-4 rounded-xl shadow-2xl border text-sm flex items-start gap-3 transition-all no-print flex-row-reverse ${
            alertMsg.type === 'success' ? 'bg-emerald-950 border-emerald-400/40 text-emerald-100' : 'bg-rose-950 border-rose-400/40 text-rose-100'
          }`}>
            {alertMsg.type === 'success' ? <CheckCircle2 className="w-5 h-5 shrink-0" /> : <AlertCircle className="w-5 h-5 shrink-0" />}
            <span className="whitespace-pre-line font-semibold leading-relaxed text-right flex-1">{alertMsg.text}</span>
          </div>
        )}
      </div>

      {uncertainOrder && <div className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-6 no-print"><div className="max-w-md bg-slate-900 rounded-xl p-6 space-y-4 text-right" dir="rtl"><p className="text-amber-300">{verificationMessage}</p><button type="button" disabled={confirmingOrder} onClick={() => void handleCompleteOrder()} className="rounded-lg bg-cyan-700 px-4 py-2 text-white">{confirmingOrder ? 'جاري التحقق...' : 'التحقق وإعادة المحاولة'}</button></div></div>}
      {/* Thermal receipt print-only view */}
      {receiptOrder && (
        <div className="hidden print:block print-area font-mono text-black bg-white" dir="rtl">
          {ReceiptLayout({})}
          {receiptOrder.paymentMethod !== 'CASH_OUT' && <>
            <div className="kot-page-break"></div>
            {BaristaKotLayout({})}
          </>}
        </div>
      )}
    </>
  );
}
