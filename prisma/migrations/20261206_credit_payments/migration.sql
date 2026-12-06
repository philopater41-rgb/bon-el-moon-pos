CREATE TABLE "CreditPayment" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "paymentMethod" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CreditPayment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CreditPayment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "SalesOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CreditPayment_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CreditPayment_orderId_createdAt_idx" ON "CreditPayment"("orderId", "createdAt");
CREATE INDEX "CreditPayment_shiftId_createdAt_idx" ON "CreditPayment"("shiftId", "createdAt");
