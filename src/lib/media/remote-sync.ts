import {
  Prisma,
  type MediaAsset as MediaAssetRecord,
  type MediaAssetStatus,
} from "@prisma/client"
import {
  MediaServiceError,
  validateImageFileMetadata,
  type MediaAssetDto,
  type UploadSessionDto,
} from "@level-insouciant/media-client"

import {
  getMediaBackendMode,
  getRemoteMediaClient,
} from "@/lib/media/config"
import { canonicalizeAssetUrl } from "@/lib/media/reference-sync"
import { isRetryableTransactionConflict } from "@/lib/media/purge-cleanup"
import { prisma } from "@/lib/prisma"

const AUTO_SYNC_MIN_INTERVAL_MS = 5_000
const SYNC_STATE_ID = "default"
const SYNC_TX_TIMEOUT_MS = 15_000
export const REMOTE_DELETING_LEASE_MS = 2 * 60 * 1000

let inFlightSync: Promise<SyncRemoteMediaResult> | null = null
let lastAutoSyncCompletedAt = 0

export type SyncRemoteMediaResult = {
  skipped: boolean
  syncedEvents: number
  lastSeq: number
  hasMore: boolean
  lastSyncedAt: string | null
}

export type RemoteUploadSessionResponse = {
  uploadId: string
  assetId: string
  objectKey: string
  uploadUrl: string
  uploadToken: string
  expiresAt: string
  maxBytes: number
  expectedSize: number
  mimeType: string
}

export function resetRemoteSyncThrottleForTests(): void {
  inFlightSync = null
  lastAutoSyncCompletedAt = 0
}

export function mapRemoteStatusToLocal(
  status: MediaAssetDto["status"]
): MediaAssetStatus | null {
  switch (status) {
    case "ACTIVE":
      return "ACTIVE"
    case "TRASHED":
      return "TRASHED"
    case "PURGING":
      return "DELETING"
    case "PURGE_FAILED":
      return "DELETE_FAILED"
    case "DELETED":
      return "DELETED"
    default:
      return null
  }
}

function buildCanonicalUrlCandidates(publicUrl: string): string[] {
  const canonical = canonicalizeAssetUrl(publicUrl)
  if (!canonical) return []
  return canonical.endsWith("://") ? [canonical] : [canonical, `${canonical}/`]
}

function canonicalPublicUrlSql(column: string): Prisma.Sql {
  return Prisma.raw(`
    CASE
      WHEN btrim(${column}) ~* '^https?://[^/?#]+' THEN
        rtrim(
          regexp_replace(
            regexp_replace(
              lower(substring(btrim(${column}) FROM '(?i)^(https?://[^/?#]+)')),
              '^(http://[^/]+):0*80$', '\\1'
            ),
            '^(https://[^/]+):0*443$', '\\1'
          ) || COALESCE(
            substring(
              split_part(split_part(btrim(${column}), '?', 1), '#', 1)
              FROM '(?i)^https?://[^/?#]+(/.*)$'
            ),
            ''
          ),
          '/'
        )
      ELSE
        rtrim(split_part(split_part(btrim(${column}), '?', 1), '#', 1), '/')
    END
  `)
}

async function resolveUnresolvedReferencesForAsset(
  tx: Prisma.TransactionClient,
  assetId: string,
  publicUrl: string
): Promise<void> {
  const txWithOptional = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    $executeRaw?: Prisma.TransactionClient["$executeRaw"]
  }
  if (!publicUrl) return

  const canonicalUrl = canonicalizeAssetUrl(publicUrl)
  const candidates = buildCanonicalUrlCandidates(publicUrl)
  if (!canonicalUrl || candidates.length === 0) return

  if (typeof txWithOptional.$executeRaw === "function") {
    await txWithOptional.$executeRaw(
      Prisma.sql`
        WITH deleted AS (
          DELETE FROM "UnresolvedMediaReference"
          WHERE ${canonicalPublicUrlSql('"publicUrl"')} = ${canonicalUrl}
          RETURNING "articleId", "contentReferenceCount", "coverReference"
        ),
        aggregated AS (
          SELECT
            "articleId",
            SUM("contentReferenceCount")::integer AS "contentReferenceCount",
            BOOL_OR("coverReference") AS "coverReference"
          FROM deleted
          GROUP BY "articleId"
        )
        INSERT INTO "ArticleMediaReference" (
          "id",
          "articleId",
          "mediaAssetId",
          "contentReferenceCount",
          "coverReference",
          "createdAt",
          "updatedAt"
        )
        SELECT
          'amr_' || replace(gen_random_uuid()::text, '-', ''),
          "articleId",
          ${assetId},
          "contentReferenceCount",
          "coverReference",
          NOW(),
          NOW()
        FROM aggregated
        ON CONFLICT ("articleId", "mediaAssetId") DO UPDATE SET
          "contentReferenceCount" = "ArticleMediaReference"."contentReferenceCount" + EXCLUDED."contentReferenceCount",
          "coverReference" = "ArticleMediaReference"."coverReference" OR EXCLUDED."coverReference",
          "updatedAt" = NOW()
      `
    )
    return
  }

  if (!txWithOptional.unresolvedMediaReference?.findMany) {
    return
  }

  const unresolved = await txWithOptional.unresolvedMediaReference.findMany({
    where: {
      publicUrl: { in: candidates },
    },
  })

  for (const ref of unresolved) {
    const claimed = await txWithOptional.unresolvedMediaReference.deleteMany({
      where: { id: ref.id },
    })
    if (claimed && typeof claimed.count === "number" && claimed.count === 0) {
      continue
    }
    await tx.articleMediaReference.upsert({
      where: {
        articleId_mediaAssetId: {
          articleId: ref.articleId,
          mediaAssetId: assetId,
        },
      },
      create: {
        articleId: ref.articleId,
        mediaAssetId: assetId,
        contentReferenceCount: ref.contentReferenceCount,
        coverReference: ref.coverReference,
      },
      update: {
        contentReferenceCount: {
          increment: ref.contentReferenceCount,
        },
        ...(ref.coverReference ? { coverReference: true } : {}),
      },
    })
  }
}

/**
 * Reconciles any UnresolvedMediaReference rows whose canonical URL now matches
 * an existing ACTIVE/TRASHED/DELETED MediaAsset projection.
 */
export async function reconcilePendingUnresolvedReferences(
  tx: Prisma.TransactionClient
): Promise<number> {
  const txWithOptional = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    $queryRaw?: Prisma.TransactionClient["$queryRaw"]
  }

  if (typeof txWithOptional.$queryRaw === "function") {
    const rows = await txWithOptional.$queryRaw<Array<{ resolvedCount: number }>>(
      Prisma.sql`
        WITH matched AS MATERIALIZED (
          SELECT
            u."id",
            u."articleId",
            u."contentReferenceCount",
            u."coverReference",
            m."id" AS "assetId"
          FROM "UnresolvedMediaReference" u
          INNER JOIN "MediaAsset" m
            ON m."status" IN ('ACTIVE', 'TRASHED', 'DELETED')
           AND ${canonicalPublicUrlSql('m."publicUrl"')}
             = ${canonicalPublicUrlSql('u."publicUrl"')}
        ),
        picked AS (
          SELECT "id", "articleId", "contentReferenceCount", "coverReference", "assetId"
          FROM matched
          ORDER BY "id" ASC
          LIMIT 100
        ),
        deleted AS (
          DELETE FROM "UnresolvedMediaReference" u
          USING picked p
          WHERE u."id" = p."id"
          RETURNING p."articleId", p."assetId", p."contentReferenceCount", p."coverReference"
        ),
        aggregated AS (
          SELECT
            "articleId",
            "assetId",
            SUM("contentReferenceCount")::integer AS "contentReferenceCount",
            BOOL_OR("coverReference") AS "coverReference"
          FROM deleted
          GROUP BY "articleId", "assetId"
        ),
        upserted AS (
          INSERT INTO "ArticleMediaReference" (
            "id",
            "articleId",
            "mediaAssetId",
            "contentReferenceCount",
            "coverReference",
            "createdAt",
            "updatedAt"
          )
          SELECT
            'amr_' || replace(gen_random_uuid()::text, '-', ''),
            "articleId",
            "assetId",
            "contentReferenceCount",
            "coverReference",
            NOW(),
            NOW()
          FROM aggregated
          ON CONFLICT ("articleId", "mediaAssetId") DO UPDATE SET
            "contentReferenceCount" = "ArticleMediaReference"."contentReferenceCount" + EXCLUDED."contentReferenceCount",
            "coverReference" = "ArticleMediaReference"."coverReference" OR EXCLUDED."coverReference",
            "updatedAt" = NOW()
          RETURNING 1
        )
        SELECT COUNT(*)::integer AS "resolvedCount" FROM deleted
      `
    )
    return rows[0]?.resolvedCount ?? 0
  }

  if (!txWithOptional.unresolvedMediaReference?.findMany) {
    return 0
  }

  const pending = await txWithOptional.unresolvedMediaReference.findMany({
    take: 100,
  })
  if (!Array.isArray(pending) || pending.length === 0) return 0

  const candidateUrls = [
    ...new Set(
      pending.flatMap((row) => buildCanonicalUrlCandidates(row.publicUrl))
    ),
  ]
  if (candidateUrls.length === 0) return 0

  const matchedAssets = await tx.mediaAsset.findMany({
    where: {
      publicUrl: { in: candidateUrls },
      status: { in: ["ACTIVE", "TRASHED", "DELETED"] },
    },
    select: {
      id: true,
      publicUrl: true,
    },
  })
  if (matchedAssets.length === 0) return 0

  const assetByCanonical = new Map(
    matchedAssets.map((asset) => [canonicalizeAssetUrl(asset.publicUrl), asset])
  )

  let resolvedCount = 0
  for (const ref of pending) {
    const asset = assetByCanonical.get(canonicalizeAssetUrl(ref.publicUrl))
    if (!asset) continue

    const claimed = await txWithOptional.unresolvedMediaReference.deleteMany({
      where: { id: ref.id },
    })
    if (claimed && typeof claimed.count === "number" && claimed.count === 0) {
      continue
    }

    await tx.articleMediaReference.upsert({
      where: {
        articleId_mediaAssetId: {
          articleId: ref.articleId,
          mediaAssetId: asset.id,
        },
      },
      create: {
        articleId: ref.articleId,
        mediaAssetId: asset.id,
        contentReferenceCount: ref.contentReferenceCount,
        coverReference: ref.coverReference,
      },
      update: {
        contentReferenceCount: {
          increment: ref.contentReferenceCount,
        },
        ...(ref.coverReference ? { coverReference: true } : {}),
      },
    })
    resolvedCount += 1
  }

  return resolvedCount
}

export async function upsertProjectedMediaAsset(
  tx: Prisma.TransactionClient,
  dto: MediaAssetDto,
  options?: { uploadedByUserId?: string | null }
): Promise<MediaAssetRecord | null> {
  const mappedStatus = mapRemoteStatusToLocal(dto.status)
  if (!mappedStatus) {
    return null
  }

  const now = new Date()
  const createdAtDate = new Date(dto.createdAt)
  const updatedAtDate = new Date(dto.updatedAt)
  const safeCreatedAt = Number.isNaN(createdAtDate.getTime())
    ? now
    : createdAtDate
  const safeUpdatedAt = Number.isNaN(updatedAtDate.getTime())
    ? now
    : updatedAtDate
  const trashedAt = dto.trashedAt ? new Date(dto.trashedAt) : null
  const deletedAt = dto.deletedAt ? new Date(dto.deletedAt) : null

  const txWithRaw = tx as Prisma.TransactionClient & {
    $executeRaw?: Prisma.TransactionClient["$executeRaw"]
  }

  let record: MediaAssetRecord | null = null

  if (typeof txWithRaw.$executeRaw === "function") {
    // Atomic monotonic upsert: prevents older DTOs from regressing remoteVersion
    // and protects same-version local DELETING / DELETE_FAILED locks.
    await txWithRaw.$executeRaw(
      Prisma.sql`
        INSERT INTO "MediaAsset" (
          "id", "displayName", "provider", "objectKey", "publicUrl",
          "originalFilename", "mimeType", "sizeBytes", "status",
          "remoteVersion", "syncedAt", "trashedAt", "deletedAt",
          "uploadedByUserId", "createdAt", "updatedAt"
        ) VALUES (
          ${dto.id},
          ${dto.displayName},
          CAST('R2' AS "MediaProvider"),
          ${dto.objectKey},
          ${dto.publicUrl},
          ${dto.originalFilename},
          ${dto.mimeType},
          ${dto.sizeBytes},
          CAST(${mappedStatus} AS "MediaAssetStatus"),
          ${dto.version},
          ${now},
          ${trashedAt},
          ${deletedAt},
          ${options?.uploadedByUserId ?? null},
          ${safeCreatedAt},
          ${safeUpdatedAt}
        )
        ON CONFLICT ("id") DO UPDATE SET
          "displayName" = EXCLUDED."displayName",
          "provider" = EXCLUDED."provider",
          "objectKey" = EXCLUDED."objectKey",
          "publicUrl" = EXCLUDED."publicUrl",
          "originalFilename" = EXCLUDED."originalFilename",
          "mimeType" = EXCLUDED."mimeType",
          "sizeBytes" = EXCLUDED."sizeBytes",
          "status" = EXCLUDED."status",
          "remoteVersion" = EXCLUDED."remoteVersion",
          "syncedAt" = EXCLUDED."syncedAt",
          "trashedAt" = EXCLUDED."trashedAt",
          "deletedAt" = EXCLUDED."deletedAt",
          "uploadedByUserId" = COALESCE("MediaAsset"."uploadedByUserId", EXCLUDED."uploadedByUserId"),
          "updatedAt" = EXCLUDED."updatedAt"
        WHERE "MediaAsset"."remoteVersion" < EXCLUDED."remoteVersion"
          OR (
            "MediaAsset"."remoteVersion" = EXCLUDED."remoteVersion"
            AND (
              "MediaAsset"."status" NOT IN ('DELETING', 'DELETE_FAILED')
              OR EXCLUDED."status" = 'DELETED'
            )
          )
      `
    )

    record = await tx.mediaAsset.findUnique({
      where: { id: dto.id },
    })
  } else {
    const existing = await tx.mediaAsset.findUnique({
      where: { id: dto.id },
    })

    if (existing && existing.remoteVersion > dto.version) {
      return existing
    }

    if (
      existing &&
      existing.remoteVersion === dto.version &&
      (existing.status === "DELETING" || existing.status === "DELETE_FAILED") &&
      mappedStatus !== "DELETED"
    ) {
      return existing
    }

    if (existing) {
      const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
        updateMany?: typeof tx.mediaAsset.updateMany
      }
      const updateData = {
        displayName: dto.displayName,
        provider: "R2" as const,
        objectKey: dto.objectKey,
        publicUrl: dto.publicUrl,
        originalFilename: dto.originalFilename,
        mimeType: dto.mimeType,
        sizeBytes: dto.sizeBytes,
        status: mappedStatus,
        remoteVersion: dto.version,
        syncedAt: now,
        trashedAt,
        deletedAt,
        ...(options?.uploadedByUserId && !existing.uploadedByUserId
          ? { uploadedByUserId: options.uploadedByUserId }
          : {}),
      }

      if (typeof txMedia.updateMany === "function") {
        await txMedia.updateMany({
          where: {
            id: dto.id,
            remoteVersion: { lte: dto.version },
          },
          data: updateData,
        })
        record = await tx.mediaAsset.findUnique({
          where: { id: dto.id },
        })
      } else {
        record = await tx.mediaAsset.update({
          where: { id: dto.id },
          data: updateData,
        })
      }
    } else {
      record = await tx.mediaAsset.create({
        data: {
          id: dto.id,
          displayName: dto.displayName,
          provider: "R2",
          objectKey: dto.objectKey,
          publicUrl: dto.publicUrl,
          originalFilename: dto.originalFilename,
          mimeType: dto.mimeType,
          sizeBytes: dto.sizeBytes,
          status: mappedStatus,
          remoteVersion: dto.version,
          syncedAt: now,
          trashedAt,
          deletedAt,
          uploadedByUserId: options?.uploadedByUserId ?? null,
          createdAt: safeCreatedAt,
          updatedAt: safeUpdatedAt,
        },
      })
    }
  }

  if (
    record &&
    (record.status === "ACTIVE" ||
      record.status === "TRASHED" ||
      record.status === "DELETED")
  ) {
    await resolveUnresolvedReferencesForAsset(
      tx,
      record.id,
      record.publicUrl ?? dto.publicUrl
    )
  }

  return record
}

async function advanceSyncCursorMonotonically(
  tx: Prisma.TransactionClient,
  nextSeq: number,
  now: Date
): Promise<number> {
  const txWithRaw = tx as Prisma.TransactionClient & {
    $queryRaw?: Prisma.TransactionClient["$queryRaw"]
  }

  if (typeof txWithRaw.$queryRaw === "function") {
    const rows = await txWithRaw.$queryRaw<Array<{ lastSeq: number }>>(
      Prisma.sql`
        INSERT INTO "MediaSyncState" ("id", "lastSeq", "lastSyncedAt", "updatedAt")
        VALUES (${SYNC_STATE_ID}, ${nextSeq}, ${now}, ${now})
        ON CONFLICT ("id") DO UPDATE SET
          "lastSeq" = GREATEST("MediaSyncState"."lastSeq", EXCLUDED."lastSeq"),
          "lastSyncedAt" = GREATEST(
            COALESCE("MediaSyncState"."lastSyncedAt", EXCLUDED."lastSyncedAt"),
            EXCLUDED."lastSyncedAt"
          ),
          "updatedAt" = EXCLUDED."updatedAt"
        RETURNING "lastSeq"
      `
    )
    return rows[0]?.lastSeq ?? nextSeq
  }

  const current = await tx.mediaSyncState.findUnique?.({
    where: { id: SYNC_STATE_ID },
  })
  const monotonicSeq = Math.max(current?.lastSeq ?? 0, nextSeq)
  await tx.mediaSyncState.upsert({
    where: { id: SYNC_STATE_ID },
    create: {
      id: SYNC_STATE_ID,
      lastSeq: monotonicSeq,
      lastSyncedAt: now,
    },
    update: {
      lastSeq: monotonicSeq,
      lastSyncedAt: now,
    },
  })
  return monotonicSeq
}

async function runIncrementalSync(
  maxPages: number
): Promise<SyncRemoteMediaResult> {
  const client = getRemoteMediaClient()
  const state = await prisma.mediaSyncState.findUnique({
    where: { id: SYNC_STATE_ID },
  })

  let cursor = state?.lastSeq ?? 0
  let syncedEvents = 0
  let hasMore = false
  let lastSyncedAt = state?.lastSyncedAt ?? null

  for (let page = 0; page < maxPages; page += 1) {
    const batch = await client.listChanges(cursor, 100)
    const now = new Date()
    const targetSeq = Math.max(
      cursor,
      batch.nextSeq,
      batch.events[batch.events.length - 1]?.seq ?? cursor
    )

    let persistedSeq = cursor
    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        persistedSeq = await prisma.$transaction(
          async (tx) => {
            for (const event of batch.events) {
              if (event.payload) {
                await upsertProjectedMediaAsset(tx, event.payload)
              } else if (event.eventType === "PURGED") {
                const existing = await tx.mediaAsset.findUnique?.({
                  where: { id: event.assetId },
                  select: {
                    id: true,
                    publicUrl: true,
                    remoteVersion: true,
                  },
                })
                const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
                  updateMany?: typeof tx.mediaAsset.updateMany
                }
                if (typeof txMedia.updateMany === "function") {
                  await txMedia.updateMany({
                    where: {
                      id: event.assetId,
                      remoteVersion: { lte: event.assetVersion },
                    },
                    data: {
                      status: "DELETED",
                      remoteVersion: event.assetVersion,
                      deletedAt: new Date(event.createdAt),
                      syncedAt: now,
                    },
                  })
                } else if (
                  existing &&
                  existing.remoteVersion <= event.assetVersion
                ) {
                  await tx.mediaAsset.update({
                    where: { id: event.assetId },
                    data: {
                      status: "DELETED",
                      remoteVersion: event.assetVersion,
                      deletedAt: new Date(event.createdAt),
                      syncedAt: now,
                    },
                  })
                }
                if (
                  existing?.publicUrl &&
                  existing.remoteVersion <= event.assetVersion
                ) {
                  await resolveUnresolvedReferencesForAsset(
                    tx,
                    existing.id,
                    existing.publicUrl
                  )
                }
              }
            }

            return advanceSyncCursorMonotonically(tx, targetSeq, now)
          },
          { timeout: SYNC_TX_TIMEOUT_MS }
        )
        break
      } catch (error) {
        if (isRetryableTransactionConflict(error) && attempt < maxAttempts - 1) {
          continue
        }
        throw error
      }
    }

    cursor = Math.max(cursor, persistedSeq)
    syncedEvents += batch.events.length
    hasMore = batch.hasMore
    lastSyncedAt = now

    if (!batch.hasMore || batch.events.length === 0) {
      break
    }
  }

  // Best-effort sweep for any pending UnresolvedMediaReference rows
  try {
    await prisma.$transaction(async (tx) => {
      await reconcilePendingUnresolvedReferences(tx)
    })
  } catch {
    // Non-fatal housekeeping
  }

  // Best-effort recovery for stale DELETING leases older than 2 minutes
  try {
    const staleCutoff = new Date(Date.now() - REMOTE_DELETING_LEASE_MS)
    const prismaMedia = prisma.mediaAsset as typeof prisma.mediaAsset & {
      updateMany?: typeof prisma.mediaAsset.updateMany
    }
    if (typeof prismaMedia.updateMany === "function") {
      await prismaMedia.updateMany({
        where: {
          status: "DELETING",
          updatedAt: { lte: staleCutoff },
        },
        data: { status: "DELETE_FAILED" },
      })
    }
  } catch {
    // Non-fatal housekeeping
  }

  lastAutoSyncCompletedAt = Date.now()
  return {
    skipped: false,
    syncedEvents,
    lastSeq: cursor,
    hasMore,
    lastSyncedAt: lastSyncedAt ? lastSyncedAt.toISOString() : null,
  }
}

export async function syncRemoteMediaChanges(options?: {
  force?: boolean
  maxPages?: number
}): Promise<SyncRemoteMediaResult> {
  if (getMediaBackendMode() !== "remote") {
    return {
      skipped: true,
      syncedEvents: 0,
      lastSeq: 0,
      hasMore: false,
      lastSyncedAt: null,
    }
  }

  const force = options?.force === true
  const maxPages = Math.min(50, Math.max(1, options?.maxPages ?? 20))

  if (inFlightSync) {
    return inFlightSync
  }

  if (!force && Date.now() - lastAutoSyncCompletedAt < AUTO_SYNC_MIN_INTERVAL_MS) {
    const state = await prisma.mediaSyncState.findUnique({
      where: { id: SYNC_STATE_ID },
    })
    return {
      skipped: true,
      syncedEvents: 0,
      lastSeq: state?.lastSeq ?? 0,
      hasMore: false,
      lastSyncedAt: state?.lastSyncedAt ? state.lastSyncedAt.toISOString() : null,
    }
  }

  const task = runIncrementalSync(maxPages).finally(() => {
    if (inFlightSync === task) {
      inFlightSync = null
    }
  })
  inFlightSync = task
  return task
}

export function normalizeMediaServiceError(error: unknown): Error {
  if (error instanceof MediaServiceError) {
    return new Error(error.code)
  }
  return error instanceof Error ? error : new Error("MEDIA_REQUEST_FAILED")
}

export async function createRemoteUploadSession(input: {
  filename: string
  displayName?: string
  mimeType: string
  sizeBytes: number
  idempotencyKey?: string
}): Promise<RemoteUploadSessionResponse> {
  if (getMediaBackendMode() !== "remote") {
    throw new Error("MEDIA_REMOTE_MODE_DISABLED")
  }

  const mimeType = validateImageFileMetadata({
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
  })

  const client = getRemoteMediaClient()
  let session: UploadSessionDto
  try {
    session = await client.createUploadSession({
      filename: input.filename.trim(),
      displayName: input.displayName?.trim() || undefined,
      mimeType,
      sizeBytes: input.sizeBytes,
      idempotencyKey: input.idempotencyKey,
    })
  } catch (error) {
    throw normalizeMediaServiceError(error)
  }

  if (!session.uploadToken) {
    throw new Error("MEDIA_UPLOAD_CONFLICT")
  }

  return {
    uploadId: session.uploadId,
    assetId: session.assetId,
    objectKey: session.objectKey,
    uploadUrl: session.uploadUrl,
    uploadToken: session.uploadToken,
    expiresAt: session.expiresAt,
    maxBytes: session.maxBytes,
    expectedSize: session.expectedSize,
    mimeType: session.mimeType,
  }
}

export async function completeRemoteUploadSession(input: {
  uploadId: string
  uploadedByUserId: string
}): Promise<{ asset: MediaAssetRecord; linkedArticleCount: number }> {
  if (getMediaBackendMode() !== "remote") {
    throw new Error("MEDIA_REMOTE_MODE_DISABLED")
  }

  const uploadId = input.uploadId.trim()
  if (!uploadId) {
    throw new Error("MEDIA_UPLOAD_NOT_FOUND")
  }

  const client = getRemoteMediaClient()
  let session: UploadSessionDto
  try {
    session = await client.getUploadSession(uploadId)
  } catch (error) {
    throw normalizeMediaServiceError(error)
  }

  if (session.status !== "COMPLETED" || !session.asset) {
    throw new Error("MEDIA_UPLOAD_NOT_COMPLETED")
  }

  const projected = await prisma.$transaction(async (tx) => {
    const record = await upsertProjectedMediaAsset(tx, session.asset!, {
      uploadedByUserId: input.uploadedByUserId,
    })
    if (!record) {
      throw new Error("MEDIA_REQUEST_FAILED")
    }
    const linkedArticleCount = await tx.articleMediaReference.count({
      where: { mediaAssetId: record.id },
    })
    return { asset: record, linkedArticleCount }
  })

  return projected
}
