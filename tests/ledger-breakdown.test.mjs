import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLedgerCollectionBreakdown, sumCollectedPayments } from '../src/lib/ledger-breakdown.ts';

test('separates deferred sales from immediate sales and credit collections', () => {
  const breakdown = buildLedgerCollectionBreakdown({
    totalNet: 2093.01,
    deferredSales: 1000,
    creditCollections: 500,
    creditCollectionsByMethod: { CASH: 500 },
    payments: {
      CASH: 1563.01,
      VISA: 30,
      INSTAPAY: 0,
      VODAFONE_CASH: 0,
      CASH_OUT: 0,
    },
  });

  assert.equal(breakdown.deferredSales, 1000);
  assert.equal(breakdown.immediateNetSales, 1093.01);
  assert.equal(breakdown.creditCollections, 500);
  assert.equal(breakdown.creditCollectionsByMethod.CASH, 500);
  assert.equal(breakdown.totalCollected, 1593.01);
});

test('unpaid deferred invoice alone yields zero collected cash', () => {
  const breakdown = buildLedgerCollectionBreakdown({
    totalNet: 10000,
    deferredSales: 10000,
    creditCollections: 0,
    payments: { CASH: 0, VISA: 0, INSTAPAY: 0, VODAFONE_CASH: 0, CASH_OUT: 0 },
  });

  assert.equal(breakdown.deferredSales, 10000);
  assert.equal(breakdown.immediateNetSales, 0);
  assert.equal(breakdown.creditCollections, 0);
  assert.equal(breakdown.totalCollected, 0);
  assert.equal(sumCollectedPayments(null), 0);
});
