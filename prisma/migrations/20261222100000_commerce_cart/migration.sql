BEGIN;

CREATE UNIQUE INDEX "Dish_id_restaurant_id_key" ON "Dish"("id", "restaurant_id");

CREATE TABLE "Cart" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "restaurant_id" TEXT,
    "budget_override" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "Cart_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Cart_budget_override_check" CHECK (
        "budget_override" IS NULL OR ("budget_override" >= 0 AND "restaurant_id" IS NOT NULL)
    ),
    CONSTRAINT "Cart_version_check" CHECK ("version" >= 0)
);

CREATE TABLE "CartItem" (
    "cart_id" UUID NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "dish_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    CONSTRAINT "CartItem_pkey" PRIMARY KEY ("cart_id", "dish_id"),
    CONSTRAINT "CartItem_quantity_check" CHECK ("quantity" BETWEEN 1 AND 99)
);

CREATE UNIQUE INDEX "Cart_user_id_key" ON "Cart"("user_id");
CREATE UNIQUE INDEX "Cart_id_restaurant_id_key" ON "Cart"("id", "restaurant_id");
CREATE INDEX "Cart_restaurant_id_idx" ON "Cart"("restaurant_id");
CREATE INDEX "CartItem_dish_id_restaurant_id_idx" ON "CartItem"("dish_id", "restaurant_id");

ALTER TABLE "Cart" ADD CONSTRAINT "Cart_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Cart" ADD CONSTRAINT "Cart_restaurant_id_fkey"
    FOREIGN KEY ("restaurant_id") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_cart_id_restaurant_id_fkey"
    FOREIGN KEY ("cart_id", "restaurant_id") REFERENCES "Cart"("id", "restaurant_id") ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE "CartItem" ADD CONSTRAINT "CartItem_dish_id_restaurant_id_fkey"
    FOREIGN KEY ("dish_id", "restaurant_id") REFERENCES "Dish"("id", "restaurant_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

COMMIT;
