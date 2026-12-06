CREATE TABLE "CustomerItemPrice" (
  "customerId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "price" DOUBLE PRECISION NOT NULL CHECK ("price" >= 0),
  CONSTRAINT "CustomerItemPrice_pkey" PRIMARY KEY ("customerId", "itemId"),
  CONSTRAINT "CustomerItemPrice_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CustomerItemPrice_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
ALTER TABLE "SalesOrderItem" ADD COLUMN "customerPriceFixed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SalesOrderItem" ADD COLUMN "invoiceDiscountRate" DOUBLE PRECISION;
ALTER TABLE "SalesOrderItem" ADD COLUMN "itemDiscountRate" DOUBLE PRECISION NOT NULL DEFAULT 0;
