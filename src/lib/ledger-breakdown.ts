export type PaymentMethodTotals = {
  CASH: number;
  VISA: number;
  INSTAPAY: number;
  VODAFONE_CASH: number;
  CASH_OUT: number;
};

export type CreditMethodTotals = {
  CASH: number;
  VISA: number;
  INSTAPAY: number;
  VODAFONE_CASH: number;
};

export const emptyPaymentTotals = (): PaymentMethodTotals => ({
  CASH: 0,
  VISA: 0,
  INSTAPAY: 0,
  VODAFONE_CASH: 0,
  CASH_OUT: 0,
});

export const emptyCreditMethodTotals = (): CreditMethodTotals => ({
  CASH: 0,
  VISA: 0,
  INSTAPAY: 0,
  VODAFONE_CASH: 0,
});

export const roundLedgerAmount = (value: number): number => Number(value.toFixed(2));

/** Sum of actual cash/bank collections (excludes unpaid DEFERRED invoices). */
export function sumCollectedPayments(payments: Partial<Record<string, number>> | undefined | null): number {
  if (!payments) return 0;
  return roundLedgerAmount(
    (payments.CASH || 0) +
      (payments.VISA || 0) +
      (payments.INSTAPAY || 0) +
      (payments.VODAFONE_CASH || 0) +
      (payments.CASH_OUT || 0),
  );
}

/** Build normalized deferred vs. collected breakdown fields for a ledger period. */
export function buildLedgerCollectionBreakdown(input: {
  totalNet: number;
  deferredSales: number;
  creditCollections: number;
  creditCollectionsByMethod?: Partial<Record<string, number>>;
  payments?: Partial<Record<string, number>>;
}) {
  const totalNet = roundLedgerAmount(input.totalNet || 0);
  const deferredSales = roundLedgerAmount(input.deferredSales || 0);
  const immediateNetSales = roundLedgerAmount(totalNet - deferredSales);
  const creditCollections = roundLedgerAmount(input.creditCollections || 0);
  const creditCollectionsByMethod: CreditMethodTotals = {
    CASH: roundLedgerAmount(input.creditCollectionsByMethod?.CASH || 0),
    VISA: roundLedgerAmount(input.creditCollectionsByMethod?.VISA || 0),
    INSTAPAY: roundLedgerAmount(input.creditCollectionsByMethod?.INSTAPAY || 0),
    VODAFONE_CASH: roundLedgerAmount(input.creditCollectionsByMethod?.VODAFONE_CASH || 0),
  };
  const totalCollected = sumCollectedPayments(input.payments);

  return {
    deferredSales,
    immediateNetSales,
    creditCollections,
    creditCollectionsByMethod,
    totalCollected,
  };
}
