-- CreateTable
CREATE TABLE "GroupCartItem" (
    "group_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "dish_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "GroupCartItem_pkey" PRIMARY KEY ("group_id","user_id","dish_id"),
    CONSTRAINT "GroupCartItem_quantity_check" CHECK ("quantity" >= 1 AND "quantity" <= 99)
);

-- CreateIndex
CREATE UNIQUE INDEX "GroupOrderSession_id_restaurant_id_key" ON "GroupOrderSession"("id", "restaurant_id");

-- CreateIndex
CREATE INDEX "GroupCartItem_group_id_user_id_idx" ON "GroupCartItem"("group_id", "user_id");

-- CreateIndex
CREATE INDEX "GroupCartItem_dish_id_restaurant_id_idx" ON "GroupCartItem"("dish_id", "restaurant_id");

-- AddForeignKey
ALTER TABLE "GroupCartItem" ADD CONSTRAINT "GroupCartItem_group_id_restaurant_id_fkey" FOREIGN KEY ("group_id", "restaurant_id") REFERENCES "GroupOrderSession"("id", "restaurant_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "GroupCartItem" ADD CONSTRAINT "GroupCartItem_group_id_user_id_fkey" FOREIGN KEY ("group_id", "user_id") REFERENCES "GroupMembership"("group_id", "user_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "GroupCartItem" ADD CONSTRAINT "GroupCartItem_dish_id_restaurant_id_fkey" FOREIGN KEY ("dish_id", "restaurant_id") REFERENCES "Dish"("id", "restaurant_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
