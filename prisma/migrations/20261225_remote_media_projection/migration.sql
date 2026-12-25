-- AlterEnum
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'TRASHED';
ALTER TYPE "MediaAssetStatus" ADD VALUE IF NOT EXISTS 'DELETED';

-- AlterTable
ALTER TABLE "Article"
ADD COLUMN "mediaReferencesIncomplete" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "MediaAsset"
ADD COLUMN "remoteVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "syncedAt" TIMESTAMP(3),
ADD COLUMN "trashedAt" TIMESTAMP(3),
ADD COLUMN "deletedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "UnresolvedMediaReference" (
    "id" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    "publicUrl" TEXT NOT NULL,
    "contentReferenceCount" INTEGER NOT NULL DEFAULT 0,
    "coverReference" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UnresolvedMediaReference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaSyncState" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "lastSyncedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MediaSyncState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UnresolvedMediaReference_publicUrl_idx" ON "UnresolvedMediaReference"("publicUrl");

-- CreateIndex
CREATE INDEX "UnresolvedMediaReference_articleId_idx" ON "UnresolvedMediaReference"("articleId");

-- CreateIndex
CREATE UNIQUE INDEX "UnresolvedMediaReference_articleId_publicUrl_key" ON "UnresolvedMediaReference"("articleId", "publicUrl");

-- AddForeignKey
ALTER TABLE "UnresolvedMediaReference" ADD CONSTRAINT "UnresolvedMediaReference_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article"("id") ON DELETE CASCADE ON UPDATE CASCADE;
