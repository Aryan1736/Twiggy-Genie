-- CreateEnum
CREATE TYPE "GroupOrderStatus" AS ENUM ('OPEN', 'PLACED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "GroupMemberRole" AS ENUM ('HOST', 'PARTICIPANT');

-- CreateEnum
CREATE TYPE "GroupMemberStatus" AS ENUM ('ACTIVE', 'LEFT', 'REMOVED');

-- CreateTable
CREATE TABLE "GroupOrderSession" (
    "id" UUID NOT NULL,
    "host_id" UUID NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "name" TEXT,
    "status" "GroupOrderStatus" NOT NULL DEFAULT 'OPEN',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "budget" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "GroupOrderSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GroupOrderSession_name_check" CHECK ("name" IS NULL OR (char_length("name") >= 1 AND char_length("name") <= 80)),
    CONSTRAINT "GroupOrderSession_revision_check" CHECK ("revision" >= 1),
    CONSTRAINT "GroupOrderSession_budget_check" CHECK ("budget" IS NULL OR "budget" >= 0),
    CONSTRAINT "GroupOrderSession_expires_check" CHECK ("expires_at" > "created_at")
);

-- CreateTable
CREATE TABLE "GroupMembership" (
    "group_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "GroupMemberRole" NOT NULL,
    "status" "GroupMemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMPTZ(3),

    CONSTRAINT "GroupMembership_pkey" PRIMARY KEY ("group_id","user_id"),
    CONSTRAINT "GroupMembership_status_left_at_check" CHECK (
        ("status" = 'ACTIVE' AND "left_at" IS NULL) OR
        ("status" IN ('LEFT', 'REMOVED') AND "left_at" IS NOT NULL)
    ),
    CONSTRAINT "GroupMembership_host_active_check" CHECK (
        ("role" = 'HOST' AND "status" = 'ACTIVE') OR
        ("role" = 'PARTICIPANT')
    )
);

-- CreateTable
CREATE TABLE "GroupInvitation" (
    "id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "token_digest" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "GroupInvitation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "GroupInvitation_digest_check" CHECK (char_length("token_digest") = 64),
    CONSTRAINT "GroupInvitation_expires_check" CHECK ("expires_at" > "created_at")
);

-- CreateIndex
CREATE INDEX "GroupOrderSession_host_id_status_expires_at_idx" ON "GroupOrderSession"("host_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "GroupOrderSession_restaurant_id_idx" ON "GroupOrderSession"("restaurant_id");

-- CreateIndex
CREATE INDEX "GroupOrderSession_expires_at_idx" ON "GroupOrderSession"("expires_at");

-- CreateIndex
CREATE INDEX "GroupMembership_user_id_status_idx" ON "GroupMembership"("user_id", "status");

-- CreateIndex
CREATE INDEX "GroupMembership_group_id_status_idx" ON "GroupMembership"("group_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "GroupMembership_one_host_per_group_key" ON "GroupMembership"("group_id") WHERE "role" = 'HOST';

-- CreateIndex
CREATE UNIQUE INDEX "GroupInvitation_token_digest_key" ON "GroupInvitation"("token_digest");

-- CreateIndex
CREATE INDEX "GroupInvitation_group_id_revoked_at_expires_at_idx" ON "GroupInvitation"("group_id", "revoked_at", "expires_at");

-- CreateIndex
CREATE INDEX "GroupInvitation_expires_at_idx" ON "GroupInvitation"("expires_at");

-- AddForeignKey
ALTER TABLE "GroupOrderSession" ADD CONSTRAINT "GroupOrderSession_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupOrderSession" ADD CONSTRAINT "GroupOrderSession_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMembership" ADD CONSTRAINT "GroupMembership_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "GroupOrderSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupMembership" ADD CONSTRAINT "GroupMembership_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GroupInvitation" ADD CONSTRAINT "GroupInvitation_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "GroupOrderSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
