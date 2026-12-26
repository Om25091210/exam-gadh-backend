-- Pay-per-test: a test can carry its own price; buying it is an Order with a testId instead of a plan.
ALTER TABLE "Test" ADD COLUMN "pricePaise" INTEGER;
ALTER TABLE "Test" ADD CONSTRAINT "Test_pricePaise_positive" CHECK ("pricePaise" IS NULL OR "pricePaise" >= 100);

ALTER TABLE "Order" ALTER COLUMN "planId" DROP NOT NULL;
ALTER TABLE "Order" ALTER COLUMN "months" SET DEFAULT 0;
ALTER TABLE "Order" ADD COLUMN "testId" UUID;
ALTER TABLE "Order" ADD CONSTRAINT "Order_testId_fkey" FOREIGN KEY ("testId") REFERENCES "Test"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Order" DROP CONSTRAINT "Order_planId_fkey";
ALTER TABLE "Order" ADD CONSTRAINT "Order_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Order" ADD CONSTRAINT "Order_plan_or_test" CHECK (("planId" IS NOT NULL) <> ("testId" IS NOT NULL));

CREATE TABLE "TestPurchase" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "testId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TestPurchase_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TestPurchase_orderId_key" ON "TestPurchase"("orderId");
CREATE UNIQUE INDEX "TestPurchase_userId_testId_key" ON "TestPurchase"("userId", "testId");
ALTER TABLE "TestPurchase" ADD CONSTRAINT "TestPurchase_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TestPurchase" ADD CONSTRAINT "TestPurchase_testId_fkey" FOREIGN KEY ("testId") REFERENCES "Test"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TestPurchase" ADD CONSTRAINT "TestPurchase_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
