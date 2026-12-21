BEGIN;

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Profile" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "CheckoutConfirmation" (
    "digest" CHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "cart_version" INTEGER NOT NULL,
    "snapshot" CHAR(64) NOT NULL,
    "stage" INTEGER NOT NULL,
    "parent_digest" CHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),

    CONSTRAINT "CheckoutConfirmation_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "cart_version" INTEGER NOT NULL,
    "confirmation_digest" CHAR(64) NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "restaurant_name" TEXT NOT NULL,
    "city" "City" NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "coordinate_source" "CoordinateSource" NOT NULL,
    "diet" "Diet" NOT NULL,
    "allergens" TEXT[],
    "budget" INTEGER,
    "total" BIGINT NOT NULL,
    "eta_minutes" INTEGER NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_due_at" TIMESTAMPTZ(3) NOT NULL,
    "preparing_due_at" TIMESTAMPTZ(3) NOT NULL,
    "dispatch_due_at" TIMESTAMPTZ(3) NOT NULL,
    "estimated_delivery_at" TIMESTAMPTZ(3) NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "order_id" UUID NOT NULL,
    "dish_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" INTEGER NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("order_id","dish_id")
);

-- CreateTable
CREATE TABLE "OrderEvent" (
    "order_id" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrderEvent_pkey" PRIMARY KEY ("order_id","status")
);

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutConfirmation_parent_digest_key" ON "CheckoutConfirmation"("parent_digest");

-- CreateIndex
CREATE INDEX "CheckoutConfirmation_user_id_idx" ON "CheckoutConfirmation"("user_id");

-- CreateIndex
CREATE INDEX "CheckoutConfirmation_cart_id_idx" ON "CheckoutConfirmation"("cart_id");

-- CreateIndex
CREATE INDEX "CheckoutConfirmation_expires_at_idx" ON "CheckoutConfirmation"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "Order_confirmation_digest_key" ON "Order"("confirmation_digest");

-- CreateIndex
CREATE INDEX "Order_user_id_created_at_idx" ON "Order"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "Order_cart_id_cart_version_key" ON "Order"("cart_id", "cart_version");

-- AddForeignKey
ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "Cart"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_parent_digest_fkey" FOREIGN KEY ("parent_digest") REFERENCES "CheckoutConfirmation"("digest") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "Cart"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_confirmation_digest_fkey" FOREIGN KEY ("confirmation_digest") REFERENCES "CheckoutConfirmation"("digest") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderEvent" ADD CONSTRAINT "OrderEvent_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Profile" ADD CONSTRAINT "Profile_revision_check" CHECK ("revision" >= 0);

ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_stage_check" CHECK (
    ("stage" = 1 AND "parent_digest" IS NULL) OR ("stage" = 2 AND "parent_digest" IS NOT NULL AND "parent_digest" <> "digest")
);
ALTER TABLE "CheckoutConfirmation" ADD CONSTRAINT "CheckoutConfirmation_time_check" CHECK (
    "cart_version" > 0 AND "expires_at" > "created_at" AND
    ("consumed_at" IS NULL OR ("consumed_at" >= "created_at" AND "consumed_at" < "expires_at"))
);

ALTER TABLE "Order" ADD CONSTRAINT "Order_amount_check" CHECK (
    "cart_version" > 0 AND "total" > 0 AND "total" <= 9007199254740991
    AND ("budget" IS NULL OR "total" <= "budget")
);
ALTER TABLE "Order" ADD CONSTRAINT "Order_delivery_check" CHECK (
    length(trim("address")) > 0 AND "lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180
    AND "eta_minutes" > 0
    AND "created_at" < "accepted_due_at" AND "accepted_due_at" < "preparing_due_at"
    AND "preparing_due_at" < "dispatch_due_at" AND "dispatch_due_at" < "estimated_delivery_at"
    AND (("status" = 'CANCELLED') = ("cancelled_at" IS NOT NULL))
    AND ("cancelled_at" IS NULL OR "cancelled_at" >= "created_at")
);

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_amount_check" CHECK ("quantity" BETWEEN 1 AND 99 AND "unit_price" > 0);

CREATE FUNCTION "reject_order_item_update"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Persisted order items cannot be updated';
END;
$$;

CREATE TRIGGER "OrderItem_immutable_update"
    BEFORE UPDATE ON "OrderItem" FOR EACH ROW EXECUTE FUNCTION "reject_order_item_update"();

COMMIT;
