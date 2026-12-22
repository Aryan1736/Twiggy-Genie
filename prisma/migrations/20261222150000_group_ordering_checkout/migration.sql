-- AlterTable: allow group-sourced orders while preserving personal order invariants
ALTER TABLE "Order"
  ALTER COLUMN "cart_id" DROP NOT NULL,
  ALTER COLUMN "cart_version" DROP NOT NULL,
  ALTER COLUMN "confirmation_digest" DROP NOT NULL,
  ADD COLUMN "group_id" UUID;

-- Update Order amount check so NULL cart_version is allowed only for group orders (enforced by Order_source_check)
ALTER TABLE "Order" DROP CONSTRAINT "Order_amount_check";
ALTER TABLE "Order" ADD CONSTRAINT "Order_amount_check" CHECK (
    ("cart_version" IS NULL OR "cart_version" > 0) AND "total" > 0 AND "total" <= 9007199254740991
    AND ("budget" IS NULL OR "total" <= "budget")
);
ALTER TABLE "Order" ADD CONSTRAINT "Order_source_check" CHECK (
    ("group_id" IS NULL AND "cart_id" IS NOT NULL AND "cart_version" IS NOT NULL AND "confirmation_digest" IS NOT NULL) OR
    ("group_id" IS NOT NULL AND "cart_id" IS NULL AND "cart_version" IS NULL AND "confirmation_digest" IS NULL)
);

-- Allow aggregated group order line quantities up to MAX_GROUP_MEMBERS (10) * 99 = 990
ALTER TABLE "OrderItem" DROP CONSTRAINT "OrderItem_amount_check";
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_amount_check" CHECK ("quantity" BETWEEN 1 AND 990 AND "unit_price" > 0);

-- CreateTable
CREATE TABLE "GroupCheckoutConfirmation" (
    "digest" CHAR(64) NOT NULL,
    "group_id" UUID NOT NULL,
    "host_id" UUID NOT NULL,
    "group_revision" INTEGER NOT NULL,
    "snapshot" CHAR(64) NOT NULL,
    "stage" INTEGER NOT NULL,
    "parent_digest" CHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "order_id" UUID,

    CONSTRAINT "GroupCheckoutConfirmation_pkey" PRIMARY KEY ("digest"),
    CONSTRAINT "GroupCheckoutConfirmation_stage_check" CHECK (
        ("stage" = 1 AND "parent_digest" IS NULL) OR
        ("stage" = 2 AND "parent_digest" IS NOT NULL AND "parent_digest" <> "digest")
    ),
    CONSTRAINT "GroupCheckoutConfirmation_time_check" CHECK (
        "group_revision" >= 1 AND "expires_at" > "created_at" AND
        ("consumed_at" IS NULL OR ("consumed_at" >= "created_at" AND "consumed_at" < "expires_at"))
    )
);

-- CreateTable
CREATE TABLE "GroupOrderContribution" (
    "order_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "dish_id" TEXT NOT NULL,
    "dish_name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" INTEGER NOT NULL,
    "display_label" TEXT NOT NULL,

    CONSTRAINT "GroupOrderContribution_pkey" PRIMARY KEY ("order_id","user_id","dish_id"),
    CONSTRAINT "GroupOrderContribution_amount_check" CHECK ("quantity" BETWEEN 1 AND 99 AND "unit_price" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "Order_group_id_key" ON "Order"("group_id");

-- CreateIndex
CREATE UNIQUE INDEX "GroupCheckoutConfirmation_parent_digest_key" ON "GroupCheckoutConfirmation"("parent_digest");

-- CreateIndex
CREATE UNIQUE INDEX "GroupCheckoutConfirmation_order_id_key" ON "GroupCheckoutConfirmation"("order_id");

-- CreateIndex
CREATE INDEX "GroupCheckoutConfirmation_group_id_idx" ON "GroupCheckoutConfirmation"("group_id");

-- CreateIndex
CREATE INDEX "GroupCheckoutConfirmation_host_id_idx" ON "GroupCheckoutConfirmation"("host_id");

-- CreateIndex
CREATE INDEX "GroupCheckoutConfirmation_expires_at_idx" ON "GroupCheckoutConfirmation"("expires_at");

-- CreateIndex
CREATE INDEX "GroupOrderContribution_order_id_idx" ON "GroupOrderContribution"("order_id");

-- CreateIndex
CREATE INDEX "GroupOrderContribution_user_id_idx" ON "GroupOrderContribution"("user_id");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "GroupOrderSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCheckoutConfirmation" ADD CONSTRAINT "GroupCheckoutConfirmation_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "GroupOrderSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCheckoutConfirmation" ADD CONSTRAINT "GroupCheckoutConfirmation_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCheckoutConfirmation" ADD CONSTRAINT "GroupCheckoutConfirmation_parent_digest_fkey" FOREIGN KEY ("parent_digest") REFERENCES "GroupCheckoutConfirmation"("digest") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupCheckoutConfirmation" ADD CONSTRAINT "GroupCheckoutConfirmation_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrderContribution" ADD CONSTRAINT "GroupOrderContribution_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrderContribution" ADD CONSTRAINT "GroupOrderContribution_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Immutability trigger matching OrderItem
CREATE TRIGGER "GroupOrderContribution_immutable_update"
    BEFORE UPDATE ON "GroupOrderContribution" FOR EACH ROW EXECUTE FUNCTION "reject_order_item_update"();
