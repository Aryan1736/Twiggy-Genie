BEGIN;

-- CreateEnum
CREATE TYPE "UserKind" AS ENUM ('account', 'evaluation');

-- CreateEnum
CREATE TYPE "Diet" AS ENUM ('veg', 'jain', 'eggetarian', 'nonveg');

-- CreateEnum
CREATE TYPE "VegType" AS ENUM ('veg', 'egg', 'nonveg');

-- CreateEnum
CREATE TYPE "CoordinateSource" AS ENUM ('provided', 'city_default');

-- CreateEnum
CREATE TYPE "City" AS ENUM ('Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai');

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "kind" "UserKind" NOT NULL,
    "email" TEXT,
    "password_hash" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Profile" (
    "user_id" UUID NOT NULL,
    "city" "City" NOT NULL,
    "address" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "coordinate_source" "CoordinateSource" NOT NULL,
    "diet" "Diet" NOT NULL,
    "allergens" TEXT[],
    "budget" INTEGER,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Profile_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "Session" (
    "digest" CHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "BearerToken" (
    "digest" CHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BearerToken_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "Restaurant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "city" "City" NOT NULL,
    "cuisine" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "open_hours" TEXT NOT NULL,
    "is_open" BOOLEAN NOT NULL,
    "price_band" INTEGER NOT NULL,

    CONSTRAINT "Restaurant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dish" (
    "id" TEXT NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "veg_type" "VegType" NOT NULL,
    "jain_friendly" BOOLEAN NOT NULL,
    "spice_level" INTEGER NOT NULL,
    "allergens" TEXT[],
    "price" INTEGER NOT NULL,
    "prep_minutes" INTEGER NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "Dish_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "Session_user_id_idx" ON "Session"("user_id");

-- CreateIndex
CREATE INDEX "Session_expires_at_idx" ON "Session"("expires_at");

-- CreateIndex
CREATE INDEX "BearerToken_user_id_idx" ON "BearerToken"("user_id");

-- CreateIndex
CREATE INDEX "BearerToken_expires_at_idx" ON "BearerToken"("expires_at");

-- CreateIndex
CREATE INDEX "Restaurant_city_idx" ON "Restaurant"("city");

-- CreateIndex
CREATE INDEX "Dish_restaurant_id_idx" ON "Dish"("restaurant_id");

-- AddForeignKey
ALTER TABLE "Profile" ADD CONSTRAINT "Profile_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BearerToken" ADD CONSTRAINT "BearerToken_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dish" ADD CONSTRAINT "Dish_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Enforce invariants that Prisma's schema does not express.
ALTER TABLE "User" ADD CONSTRAINT "User_credentials_by_kind" CHECK (
    ("kind" = 'account' AND "email" IS NOT NULL AND "password_hash" IS NOT NULL)
    OR ("kind" = 'evaluation' AND "email" IS NULL AND "password_hash" IS NULL)
);
ALTER TABLE "Profile" ADD CONSTRAINT "Profile_valid_budget" CHECK ("budget" >= 0);
ALTER TABLE "Profile" ADD CONSTRAINT "Profile_valid_point" CHECK ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180);
ALTER TABLE "Profile" ADD CONSTRAINT "Profile_valid_allergens" CHECK (
    "allergens" IS NOT NULL AND array_position("allergens", NULL) IS NULL AND
    "allergens" <@ ARRAY['peanut','tree_nut','shellfish','egg','dairy','soy','gluten']::TEXT[]
);
ALTER TABLE "Restaurant" ADD CONSTRAINT "Restaurant_valid_data" CHECK (
    "lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180 AND "rating" BETWEEN 0 AND 5 AND "price_band" > 0
);
ALTER TABLE "Dish" ADD CONSTRAINT "Dish_valid_data" CHECK (
    "price" > 0 AND "prep_minutes" > 0 AND "spice_level" BETWEEN 0 AND 5 AND "rating" BETWEEN 0 AND 5
    AND (NOT "jain_friendly" OR "veg_type" = 'veg')
);
ALTER TABLE "Dish" ADD CONSTRAINT "Dish_valid_allergens" CHECK (
    "allergens" IS NOT NULL AND array_position("allergens", NULL) IS NULL AND
    "allergens" <@ ARRAY['peanut','tree_nut','shellfish','egg','dairy','soy','gluten']::TEXT[]
);

COMMIT;
