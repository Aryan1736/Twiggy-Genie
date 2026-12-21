-- CreateEnum
CREATE TYPE "GenieCheckoutPhase" AS ENUM ('NONE', 'AWAITING_FIRST', 'AWAITING_SECOND', 'PLACING_FIRST', 'PLACING_FINAL', 'COMPLETED', 'REJECTED', 'EXPIRED', 'INVALIDATED');

-- CreateTable
CREATE TABLE "GenieConversation" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "constraints" JSONB NOT NULL DEFAULT '{}',
    "clarification" TEXT,
    "cart" JSONB,
    "phase" "GenieCheckoutPhase" NOT NULL DEFAULT 'NONE',
    "preview" JSONB,
    "confirmation" TEXT,
    "active_message" UUID,
    "active_until" TIMESTAMPTZ(3),

    CONSTRAINT "GenieConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GenieTurn" (
    "user_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "request_digest" CHAR(64) NOT NULL,
    "approved_stage" INTEGER,
    "preview_id" UUID,
    "receipt" JSONB,

    CONSTRAINT "GenieTurn_pkey" PRIMARY KEY ("user_id","message_id")
);

-- CreateIndex
CREATE INDEX "GenieConversation_user_id_updated_at_idx" ON "GenieConversation"("user_id", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "GenieConversation_id_user_id_key" ON "GenieConversation"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "GenieTurn_conversation_id_sequence_key" ON "GenieTurn"("conversation_id", "sequence");

-- AddForeignKey
ALTER TABLE "GenieConversation" ADD CONSTRAINT "GenieConversation_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GenieTurn" ADD CONSTRAINT "GenieTurn_conversation_id_user_id_fkey" FOREIGN KEY ("conversation_id", "user_id") REFERENCES "GenieConversation"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
