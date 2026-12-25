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
import {
  isLockTimeoutError,
  isRetryableTransactionConflict,
  reconcilePendingDeletedAssetCleanups,
  resetCleanupSchedulerForTests,
} from "@/lib/media/purge-cleanup"
import { prisma } from "@/lib/prisma"

const AUTO_SYNC_MIN_INTERVAL_MS = 5_000
const SYNC_STATE_ID = "default"
const SYNC_EVENT_CHUNK_SIZE = 25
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
  resetCleanupSchedulerForTests()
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

async function lockCanonicalUrlForProjection(
  tx: Prisma.TransactionClient,
  publicUrl: string
): Promise<void> {
  const canonical = canonicalizeAssetUrl(publicUrl)
  if (!canonical) return
  const txWithRaw = tx as Prisma.TransactionClient & {
    $executeRaw?: Prisma.TransactionClient["$executeRaw"]
  }
  if (typeof txWithRaw.$executeRaw !== "function") return
  await txWithRaw.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-url:' || ${canonical}))`
  )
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

  const candidates = buildCanonicalUrlCandidates(publicUrl)
  if (candidates.length === 0) return

  // Set-based atomic promotion on PostgreSQL: DELETE ... RETURNING + GROUP BY +
  // INSERT ... ON CONFLICT DO UPDATE promotes hundreds/thousands of rows in a
  // single round-trip instead of N individual deleteMany + upsert calls.
  if (typeof txWithOptional.$executeRaw === "function") {
    await txWithOptional.$executeRaw(
      Prisma.sql`
        WITH deleted AS (
          DELETE FROM "UnresolvedMediaReference"
          WHERE "publicUrl" IN (${Prisma.join(candidates)})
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
 * Belt-and-suspenders sweep reconciling any UnresolvedMediaReference rows whose
 * canonical URL now matches an existing ACTIVE/TRASHED/DELETED MediaAsset projection.
 * Uses a MATERIALIZED CTE Hash Join + set-based DELETE RETURNING / UPSERT on
 * PostgreSQL so ORDER BY ... LIMIT 100 cannot lure the planner into a Nested Loop
 * over thousands of unrelated external URLs.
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
           AND rtrim(split_part(split_part(m."publicUrl", '?', 1), '#', 1), '/')
             = rtrim(split_part(split_part(u."publicUrl", '?', 1), '#', 1), '/')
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

  // Serialize against concurrent article saves inserting UnresolvedMediaReference for the same URL.
  if (
    mappedStatus === "ACTIVE" ||
    mappedStatus === "TRASHED" ||
    mappedStatus === "DELETED"
  ) {
    await lockCanonicalUrlForProjection(tx, dto.publicUrl)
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
    // Atomic monotonic upsert: prevents both concurrent-create P2002 and
    // older DTOs overwriting a newer remoteVersion already committed in DB.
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
    // Unit-test path with mocked Prisma transaction client: still enforce
    // conditional version guard via updateMany(where: { remoteVersion: { lte } }).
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
  maxPages: number,
  lockTimeoutMs?: number
): Promise<SyncRemoteMediaResult> {
  const client = getRemoteMediaClient()
  const state = await prisma.mediaSyncState.findUnique({
    where: { id: SYNC_STATE_ID },
  })

  let cursor = state?.lastSeq ?? 0
  let syncedEvents = 0
  let hasMore = false
  let lockTimedOut = false
  let lastSyncedAt = state?.lastSyncedAt ?? null

  for (let page = 0; page < maxPages; page += 1) {
    const batch = await client.listChanges(cursor, 100)
    const now = new Date()

    // Split large pages into ordered chunks so heavy batches (e.g. 100 PURGED
    // events with thousands of matching unresolved refs) commit incrementally
    // and monotonically advance the cursor without hitting transaction timeouts.
    const eventChunks: Array<{
      events: typeof batch.events
      targetSeq: number
    }> = []
    if (batch.events.length === 0) {
      eventChunks.push({
        events: [],
        targetSeq: Math.max(cursor, batch.nextSeq),
      })
    } else {
      for (let i = 0; i < batch.events.length; i += SYNC_EVENT_CHUNK_SIZE) {
        const slice = batch.events.slice(i, i + SYNC_EVENT_CHUNK_SIZE)
        const isLastSlice = i + SYNC_EVENT_CHUNK_SIZE >= batch.events.length
        const lastEventSeq = slice[slice.length - 1]?.seq ?? cursor
        eventChunks.push({
          events: slice,
          targetSeq: isLastSlice
            ? Math.max(cursor, batch.nextSeq, lastEventSeq)
            : Math.max(cursor, lastEventSeq),
        })
      }
    }

    const maxChunkAttempts = 3
    for (const chunk of eventChunks) {
      let persistedSeq = cursor
      let chunkCommitted = false
      for (let attempt = 0; attempt < maxChunkAttempts; attempt += 1) {
        try {
          persistedSeq = await prisma.$transaction(
            async (tx) => {
              const txRaw = tx as Prisma.TransactionClient & {
                $executeRaw?: Prisma.TransactionClient["$executeRaw"]
              }
              if (
                lockTimeoutMs !== undefined &&
                typeof txRaw.$executeRaw === "function"
              ) {
                await txRaw.$executeRaw(
                  Prisma.sql`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`
                )
              }

              // Pre-collect & sort ALL canonical URLs touched by this chunk
              // (both payload events and payloadless PURGED events) and acquire
              // URL advisory locks in canonical ascending order BEFORE projecting
              // any event, matching syncArticleMediaReferences' exact lock order
              // so multi-URL chunks can NEVER deadlock with concurrent edits!
              const payloadlessPurgeIds: string[] = []
              const chunkUrlsToLock: string[] = []
              for (const event of chunk.events) {
                if (event.payload?.publicUrl) {
                  const canonical = canonicalizeAssetUrl(event.payload.publicUrl)
                  if (canonical) chunkUrlsToLock.push(canonical)
                } else if (event.eventType === "PURGED") {
                  payloadlessPurgeIds.push(event.assetId)
                }
              }

              const existingById = new Map<
                string,
                {
                  id: string
                  publicUrl: string
                  remoteVersion: number
                  status: MediaAssetStatus
                }
              >()
              if (
                payloadlessPurgeIds.length > 0 &&
                typeof tx.mediaAsset.findMany === "function"
              ) {
                const rows = await tx.mediaAsset.findMany({
                  where: { id: { in: [...new Set(payloadlessPurgeIds)] } },
                  select: {
                    id: true,
                    publicUrl: true,
                    remoteVersion: true,
                    status: true,
                  },
                })
                for (const row of rows ?? []) {
                  existingById.set(row.id, row)
                  if (row.publicUrl) {
                    const canonical = canonicalizeAssetUrl(row.publicUrl)
                    if (canonical) chunkUrlsToLock.push(canonical)
                  }
                }
              }

              for (const url of [...new Set(chunkUrlsToLock)].sort()) {
                await lockCanonicalUrlForProjection(tx, url)
              }

              for (const event of chunk.events) {
                if (event.payload) {
                  await upsertProjectedMediaAsset(tx, event.payload)
                } else if (event.eventType === "PURGED") {
                  const existing =
                    existingById.get(event.assetId) ??
                    (await tx.mediaAsset.findUnique?.({
                      where: { id: event.assetId },
                      select: {
                        id: true,
                        publicUrl: true,
                        remoteVersion: true,
                        status: true,
                      },
                    }))
                  if (existing?.publicUrl && !existingById.has(event.assetId)) {
                    await lockCanonicalUrlForProjection(tx, existing.publicUrl)
                  }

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
                    if (existing.publicUrl) {
                      await resolveUnresolvedReferencesForAsset(
                        tx,
                        existing.id,
                        existing.publicUrl
                      )
                    }
                  }
                }
              }

              const candidateSeq = Math.max(cursor, chunk.targetSeq)
              return advanceSyncCursorMonotonically(tx, candidateSeq, now)
            },
            { timeout: SYNC_TX_TIMEOUT_MS }
          )
          chunkCommitted = true
          break
        } catch (error) {
          if (lockTimeoutMs !== undefined && isLockTimeoutError(error)) {
            lockTimedOut = true
            hasMore = true
            break
          }
          if (
            isRetryableTransactionConflict(error) &&
            attempt < maxChunkAttempts - 1
          ) {
            continue
          }
          throw error
        }
      }
      if (lockTimedOut || !chunkCommitted) {
        break
      }
      cursor = Math.max(cursor, persistedSeq)
      syncedEvents += chunk.events.length
    }

    if (lockTimedOut) {
      break
    }

    hasMore = batch.hasMore
    lastSyncedAt = now

    if (!batch.hasMore || batch.events.length === 0) {
      break
    }
  }

  // Step A: Best-effort global unresolved sweep with a short lock_timeout (150ms)
  // so a concurrent transaction holding a lock on UnresolvedMediaReference can
  // never stall interactive listMediaAssets calls.
  try {
    await prisma.$transaction(
      async (tx) => {
        const txRaw = tx as Prisma.TransactionClient & {
          $executeRaw?: Prisma.TransactionClient["$executeRaw"]
        }
        if (typeof txRaw.$executeRaw === "function") {
          await txRaw.$executeRaw(
            Prisma.sql`SELECT set_config('lock_timeout', '150ms', true)`
          )
        }
        await reconcilePendingUnresolvedReferences(tx)
      },
      { timeout: 2_000 }
    )
  } catch {
    // Non-fatal: per-event URL resolution and sync cursor already committed.
  }

  // Step B: Independent best-effort expired DELETING lease recovery using a
  // short lock_timeout + FOR UPDATE SKIP LOCKED so a row-locked MediaAsset
  // never stalls interactive listMediaAssets calls while unlocked expired
  // leases still recover immediately.
  try {
    const staleCutoff = new Date(Date.now() - REMOTE_DELETING_LEASE_MS)
    await prisma.$transaction(
      async (tx) => {
        const txRaw = tx as Prisma.TransactionClient & {
          $executeRaw?: Prisma.TransactionClient["$executeRaw"]
        }
        if (typeof txRaw.$executeRaw === "function") {
          await txRaw.$executeRaw(
            Prisma.sql`SELECT set_config('lock_timeout', '150ms', true)`
          )
          await txRaw.$executeRaw(
            Prisma.sql`
              UPDATE "MediaAsset"
              SET "status" = CAST('DELETE_FAILED' AS "MediaAssetStatus"),
                  "updatedAt" = NOW()
              WHERE "id" IN (
                SELECT "id"
                FROM "MediaAsset"
                WHERE "status" = CAST('DELETING' AS "MediaAssetStatus")
                  AND "updatedAt" <= ${staleCutoff}
                FOR UPDATE SKIP LOCKED
              )
            `
          )
          return
        }
        const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
          updateMany?: typeof tx.mediaAsset.updateMany
        }
        if (typeof txMedia.updateMany === "function") {
          await txMedia.updateMany({
            where: {
              status: "DELETING",
              updatedAt: { lte: staleCutoff },
            },
            data: { status: "DELETE_FAILED" },
          })
        }
      },
      { timeout: 2_000 }
    )
  } catch {
    // Non-fatal housekeeping.
  }

  // Step C: Strictly time-bounded non-blocking background cleanup so interactive
  // listMediaAssets / sync calls always stay well under 1s while steadily draining
  // deleted-asset references across subsequent calls.
  await reconcilePendingDeletedAssetCleanups({
    maxAssets: 3,
    maxDurationMs: 800,
    maxBatchesPerAsset: 1,
    batchSize: 10,
  })

  // Record completion timestamp AFTER cleanup finishes (only when no event
  // chunk aborted on lock_timeout, so unlocked follow-up requests resume
  // immediately without waiting for the 5s throttle).
  if (!lockTimedOut) {
    lastAutoSyncCompletedAt = Date.now()
  }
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
  lockTimeoutMs?: number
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
  const lockTimeoutMs = options?.lockTimeoutMs

  if (inFlightSync) {
    if (lockTimeoutMs === undefined) {
      return inFlightSync
    }
    const waitMs = Math.max(50, lockTimeoutMs)
    const TIMEOUT_SENTINEL = Symbol("sync-wait-timeout")
    let timer: ReturnType<typeof setTimeout> | undefined
    const raced = await Promise.race([
      inFlightSync,
      new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), waitMs)
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })

    if (raced !== TIMEOUT_SENTINEL) {
      return raced
    }

    // Short-budget caller (e.g. interactive listMediaAssets) returns existing
    // local projection immediately while the in-flight manual sync continues
    // independently to advance the cursor.
    const state = await prisma.mediaSyncState.findUnique({
      where: { id: SYNC_STATE_ID },
    })
    return {
      skipped: true,
      syncedEvents: 0,
      lastSeq: state?.lastSeq ?? 0,
      hasMore: true,
      lastSyncedAt: state?.lastSyncedAt ? state.lastSyncedAt.toISOString() : null,
    }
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

  const task = runIncrementalSync(maxPages, lockTimeoutMs).finally(() => {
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
