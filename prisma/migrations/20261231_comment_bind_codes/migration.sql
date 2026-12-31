-- CreateTable
CREATE TABLE "CommentBindCode" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentBindCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommentBindCode_codeHash_key" ON "CommentBindCode"("codeHash");

-- CreateIndex
CREATE INDEX "CommentBindCode_expiresAt_idx" ON "CommentBindCode"("expiresAt");
