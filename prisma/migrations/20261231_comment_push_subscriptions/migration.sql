-- CreateTable
CREATE TABLE "CommentPushSubscription" (
    "id" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "scene" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "threadId" INTEGER NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommentPushSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CommentPushSubscription_enabled_idx" ON "CommentPushSubscription"("enabled");

-- CreateIndex
CREATE UNIQUE INDEX "CommentPushSubscription_target_key" ON "CommentPushSubscription"("botId", "scene", "targetId", "threadId");
