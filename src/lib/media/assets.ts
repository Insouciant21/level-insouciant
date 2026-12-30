import {
  Prisma,
  type MediaAsset as MediaAssetRecord,
  type MediaAssetStatus,
} from "@prisma/client"
import {
  MediaServiceError,
  uploadDirectBytesWithMeta,
  validateImageFileMetadata,
} from "@level-insouciant/media-client"

import { getRemoteMediaClient } from "@/lib/media/config"
import { resolveBlogMediaUrl } from "@/lib/media/delivery"
import { prisma } from "@/lib/prisma"
import { canonicalizeAssetUrl } from "@/lib/media/reference-sync"
import {
  articleForMediaSelect,
  buildArticleRewrites,
  cleanupArticleReferencesBeforeUnlink,
  finalizeRemotePurgedAsset,
  hasRemainingPendingReferences,
  isRetryableTransactionConflict,
  writeDeletedTombstone,
} from "@/lib/media/purge-cleanup"
import {
  normalizeMediaServiceError,
  REMOTE_DELETING_LEASE_MS,
  syncRemoteMediaChanges,
  upsertProjectedMediaAsset,
} from "@/lib/media/remote-sync"

export type MediaProviderKey = "oss" | "cos" | "r2"

export type MediaListStatus = "all" | "linked" | "unlinked"

export type MediaListQuery = {
  query?: string
  status?: MediaListStatus
  page?: number
  pageSize?: number
  allowStaleCache?: boolean
}

export type MediaArticleReference = {
  id: string
  slug: string
  title: string
  draft: boolean
  contentReferenceCount: number
  coverReference: boolean
}

export type MediaAssetSummary = {
  id: string
  displayName: string
  provider: MediaProviderKey
  objectKey: string
  publicUrl: string
  thumbnailUrl?: string
  originalFilename: string
  mimeType: string
  sizeBytes: number
  status: string
  remoteVersion?: number
  trashedAt?: string | null
  createdAt: string
  updatedAt: string
  linkedArticleCount: number
}

export type MediaAssetDetails = MediaAssetSummary & {
  articles: MediaArticleReference[]
}

export type MediaListResult = {
  items: MediaAssetSummary[]
  page: number
  pageSize: number
  total: number
  totalPages: number
  lastSyncedAt?: string | null
  syncWarning?: string | null
}

export type DeleteMediaResult = {
  assetId: string
  status: "DELETED" | "DELETE_FAILED" | "TRASHED"
  affectedArticleCount: number
  pendingReferenceCleanup?: boolean
}

const listableAssetStatuses: MediaAssetStatus[] = [
  "ACTIVE",
  "TRASHED",
  "DELETE_FAILED",
]

function toProviderKey(provider: string): MediaProviderKey {
  const normalized = provider.toLowerCase()

  if (normalized === "oss" || normalized === "cos" || normalized === "r2") {
    return normalized
  }

  throw new Error("MEDIA_STORAGE_NOT_CONFIGURED")
}

export function toMediaAssetSummary(
  asset: MediaAssetRecord,
  linkedArticleCount: number
): MediaAssetSummary {
  const summary: MediaAssetSummary = {
    id: asset.id,
    displayName: asset.displayName,
    provider: toProviderKey(asset.provider),
    objectKey: asset.objectKey,
    publicUrl: asset.publicUrl,
    thumbnailUrl: resolveBlogMediaUrl(asset.publicUrl, "thumb"),
    originalFilename: asset.originalFilename,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    status: asset.status,
    createdAt: asset.createdAt.toISOString(),
    updatedAt: asset.updatedAt.toISOString(),
    linkedArticleCount,
  }

  if (typeof asset.remoteVersion === "number") {
    summary.remoteVersion = asset.remoteVersion
  }
  if (asset.trashedAt !== undefined) {
    summary.trashedAt = asset.trashedAt ? asset.trashedAt.toISOString() : null
  }

  return summary
}

function clampPage(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback
  }

  return Math.max(1, Math.floor(value as number))
}

function clampPageSize(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return 24
  }

  return Math.min(100, Math.max(1, Math.floor(value as number)))
}

export async function listMediaAssets(
  query: MediaListQuery = {}
): Promise<MediaListResult> {
  let lastSyncedAt: string | null = null
  let syncWarning: string | null = null

  try {
    const syncResult = await syncRemoteMediaChanges()
    lastSyncedAt = syncResult.lastSyncedAt
  } catch (error) {
    const normalized = normalizeMediaServiceError(error)
    if (!query.allowStaleCache) {
      throw normalized
    }
    syncWarning = normalized.message
  }

  const normalizedQuery = query.query?.trim() ?? ""
  const status = query.status ?? "all"
  const page = clampPage(query.page, 1)
  const pageSize = clampPageSize(query.pageSize)

  const where: Prisma.MediaAssetWhereInput = {
    OR: [
      {
        status: {
          in: listableAssetStatuses,
        },
      },
      {
        status: "DELETED",
        articleReferences: {
          some: {},
        },
      },
    ],
    ...(normalizedQuery
      ? {
          displayName: {
            contains: normalizedQuery,
            mode: "insensitive",
          },
        }
      : {}),
    ...(status === "linked"
      ? {
          articleReferences: {
            some: {},
          },
        }
      : status === "unlinked"
        ? {
            articleReferences: {
              none: {},
            },
          }
        : {}),
  }

  const [assets, total] = await Promise.all([
    prisma.mediaAsset.findMany({
      where,
      orderBy: {
        createdAt: "desc",
      },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        _count: {
          select: {
            articleReferences: true,
          },
        },
      },
    }),
    prisma.mediaAsset.count({
      where,
    }),
  ])

  return {
    items: assets.map((asset) =>
      toMediaAssetSummary(asset, asset._count.articleReferences)
    ),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    lastSyncedAt,
    syncWarning,
  }
}

export async function getMediaAssetDetails(
  id: string
): Promise<MediaAssetDetails | null> {
  const asset = await prisma.mediaAsset.findUnique({
    where: { id },
    include: {
      articleReferences: {
        orderBy: {
          article: {
            publishedAt: "desc",
          },
        },
        include: {
          article: {
            select: {
              id: true,
              slug: true,
              title: true,
              draft: true,
            },
          },
        },
      },
    },
  })

  if (!asset) {
    return null
  }

  const articles: MediaArticleReference[] = asset.articleReferences.map(
    (reference) => ({
      id: reference.article.id,
      slug: reference.article.slug,
      title: reference.article.title,
      draft: reference.article.draft,
      contentReferenceCount: reference.contentReferenceCount,
      coverReference: reference.coverReference,
    })
  )

  return {
    ...toMediaAssetSummary(asset, articles.length),
    articles,
  }
}

export async function createMediaAsset(input: {
  file: File
  uploadedByUserId: string
}): Promise<MediaAssetSummary> {
  const contentType = validateImageFileMetadata({
    filename: input.file.name,
    mimeType: input.file.type,
    sizeBytes: input.file.size,
  })

  const client = getRemoteMediaClient()
  const bytes = new Uint8Array(await input.file.arrayBuffer())
  try {
    const session = await client.createUploadSession({
      filename: input.file.name.trim(),
      mimeType: contentType,
      sizeBytes: bytes.byteLength,
    })
    let remoteAsset = session.status === "COMPLETED" ? session.asset : null
    if (!remoteAsset) {
      if (!session.uploadToken) {
        throw new Error("MEDIA_UPLOAD_CONFLICT")
      }
      const uploaded = await uploadDirectBytesWithMeta({
        uploadUrl: session.uploadUrl,
        uploadToken: session.uploadToken,
        body: bytes,
        contentType,
      })
      // PUT responses redact cross-owner metadata for short-lived uploadTokens;
      // re-read the authoritative asset via the server's assets:read client before projecting to PG.
      remoteAsset = uploaded.deduplicated
        ? await client.getAsset(uploaded.asset.id)
        : uploaded.asset
    }
    const projected = await prisma.$transaction(async (tx) => {
      const record = await upsertProjectedMediaAsset(tx, remoteAsset, {
        uploadedByUserId: input.uploadedByUserId,
      })
      if (!record) {
        throw new Error("MEDIA_REQUEST_FAILED")
      }
      const linkedCount = await tx.articleMediaReference.count({
        where: { mediaAssetId: record.id },
      })
      return toMediaAssetSummary(record, linkedCount)
    })
    return projected
  } catch (error) {
    throw normalizeMediaServiceError(error)
  }
}

export async function renameMediaAsset(
  id: string,
  displayName: string
): Promise<MediaAssetSummary> {
  const normalizedDisplayName = displayName.trim()

  if (!normalizedDisplayName) {
    throw new Error("INVALID_MEDIA_DISPLAY_NAME")
  }

  const client = getRemoteMediaClient()
  let remoteAsset
  try {
    remoteAsset = await client.renameAsset(id, normalizedDisplayName)
  } catch (error) {
    throw normalizeMediaServiceError(error)
  }

  return prisma.$transaction(async (tx) => {
    const record = await upsertProjectedMediaAsset(tx, remoteAsset)
    if (!record) {
      throw new Error("MEDIA_ASSET_NOT_FOUND")
    }
    const linkedCount = await tx.articleMediaReference.count({
      where: { mediaAssetId: record.id },
    })
    return toMediaAssetSummary(record, linkedCount)
  })
}

export async function restoreMediaAsset(
  id: string
): Promise<MediaAssetSummary> {
  const client = getRemoteMediaClient()
  let remoteAsset
  try {
    remoteAsset = await client.restoreAsset(id)
  } catch (error) {
    throw normalizeMediaServiceError(error)
  }

  return runWithConflictRetry(() =>
    prisma.$transaction(async (tx) => {
      const record = await upsertProjectedMediaAsset(tx, remoteAsset)
      if (!record) {
        throw new Error("MEDIA_ASSET_NOT_FOUND")
      }
      const linkedCount = await tx.articleMediaReference.count({
        where: { mediaAssetId: record.id },
      })
      return toMediaAssetSummary(record, linkedCount)
    })
  )
}

function normalizePurgeWorkerError(error: unknown): Error {
  if (
    error instanceof MediaServiceError &&
    (error.status === 401 ||
      error.status === 403 ||
      error.code === "AUTH_REQUIRED" ||
      error.code === "FORBIDDEN" ||
      error.code === "MEDIA_PURGE_FORBIDDEN")
  ) {
    return new Error("MEDIA_PURGE_FORBIDDEN")
  }
  return normalizeMediaServiceError(error)
}

async function runWithConflictRetry<T>(
  work: () => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      if (isRetryableTransactionConflict(error) && attempt < maxAttempts - 1) {
        continue
      }
      throw error
    }
  }
  throw new Error("MEDIA_REQUEST_FAILED")
}

/**
 * Simple conservative guard for drafts whose MDX failed to parse
 * (`mediaReferencesIncomplete = true`): blocks permanent deletion if the cover
 * matches, the raw draft text contains the canonical/raw URL, or any HTTP(S)
 * URL token in the draft canonicalizes to the asset URL (covering uppercase
 * scheme/host and default `:80`/`:443` port variants). Intentionally accepts
 * false positives on code snippets until the draft is fixed.
 */
function incompleteDraftReferencesUrl(
  draft: { content: string; cover: string | null },
  canonicalUrl: string,
  rawPublicUrl?: string
): boolean {
  if (
    draft.cover !== null &&
    canonicalizeAssetUrl(draft.cover) === canonicalUrl
  ) {
    return true
  }
  const lowerContent = draft.content.toLowerCase()
  if (lowerContent.includes(canonicalUrl.toLowerCase())) {
    return true
  }
  const trimmedRaw = rawPublicUrl?.trim()
  if (trimmedRaw && lowerContent.includes(trimmedRaw.toLowerCase())) {
    return true
  }
  if (/^https?:\/\//i.test(canonicalUrl)) {
    const httpUrlRe = /https?:\/\/[^\s"'<>)\]`]+/gi
    let match: RegExpExecArray | null
    while ((match = httpUrlRe.exec(draft.content)) !== null) {
      if (canonicalizeAssetUrl(match[0]) === canonicalUrl) {
        return true
      }
    }
  }
  return false
}

async function assertNoBlockingIncompleteDrafts(
  tx: Prisma.TransactionClient,
  canonicalUrl: string,
  rawPublicUrl: string,
  errorCode: string
): Promise<void> {
  const txOptional = tx as Prisma.TransactionClient & {
    article?: Prisma.TransactionClient["article"]
  }
  if (!txOptional.article?.findMany) return

  const incompleteDrafts = await txOptional.article.findMany({
    where: { mediaReferencesIncomplete: true },
    select: { id: true, content: true, cover: true },
  })
  for (const draft of incompleteDrafts ?? []) {
    if (incompleteDraftReferencesUrl(draft, canonicalUrl, rawPublicUrl)) {
      throw new Error(errorCode)
    }
  }
}

function isExplicitPreUnlinkRejection(code: string): boolean {
  return (
    code === "MEDIA_PURGE_FORBIDDEN" ||
    code === "MEDIA_ASSET_VERSION_CONFLICT" ||
    code === "MEDIA_ASSET_NOT_AVAILABLE"
  )
}

function isRemoteRemovedStatus(status: string): boolean {
  return status === "REMOVED" || status === "DELETED"
}

async function revertClaimedDeletingStatus(input: {
  id: string
  remoteVersion: number
  claimTime: Date
  targetStatus: MediaAssetStatus
}): Promise<number> {
  const res = await prisma.mediaAsset.updateMany({
    where: {
      id: input.id,
      status: "DELETING",
      remoteVersion: input.remoteVersion,
      updatedAt: input.claimTime,
    },
    data: { status: input.targetStatus },
  })
  return res.count
}

/**
 * Blog-owned permanent removal protocol:
 * 1. Clean all linked article/cover references inside Blog FIRST (while local
 *    `DELETING` blocks any concurrent article edit from adding new references).
 * 2. Verify zero remaining local references and zero blocking incomplete drafts.
 * 3. Only after local references are guaranteed zero, call `client.unlinkAsset`
 *    with the Blog token to release the `blog` pool reference (background GC on
 *    the media server handles physical R2 deletion asynchronously once all pools
 *    release the underlying object).
 * 4. Persist the local `DELETED` tombstone.
 */
async function executeBlogFirstUnlink(input: {
  client: ReturnType<typeof getRemoteMediaClient>
  id: string
  asset: MediaAssetRecord
  remoteVersion: number
  claimTime: Date
  editorUserId: string | null
  initialStatus: MediaAssetStatus
  canonicalUrl: string
  urlCandidates: string[]
}): Promise<DeleteMediaResult> {
  const {
    client,
    id,
    asset,
    remoteVersion,
    claimTime,
    editorUserId,
    initialStatus,
    canonicalUrl,
    urlCandidates,
  } = input

  const progress = { affectedArticleCount: 0 }
  let cleanupResult: {
    affectedArticleCount: number
    hasRemainingReferences: boolean
  }

  try {
    cleanupResult = await cleanupArticleReferencesBeforeUnlink({
      id,
      asset,
      editorUserId,
      progress,
    })
  } catch (error) {
    const fallbackStatus: MediaAssetStatus =
      progress.affectedArticleCount === 0 && initialStatus !== "DELETE_FAILED"
        ? "TRASHED"
        : "DELETE_FAILED"
    await revertClaimedDeletingStatus({
      id,
      remoteVersion,
      claimTime,
      targetStatus: fallbackStatus,
    }).catch(() => undefined)
    throw error
  }

  const affectedArticleCount = cleanupResult.affectedArticleCount

  if (cleanupResult.hasRemainingReferences) {
    await revertClaimedDeletingStatus({
      id,
      remoteVersion,
      claimTime,
      targetStatus: "DELETE_FAILED",
    }).catch(() => undefined)
    return {
      assetId: id,
      status: "DELETE_FAILED",
      affectedArticleCount,
      pendingReferenceCleanup: true,
    }
  }

  // Final zero-reference verification right before authorizing remote pool unlink.
  try {
    const stillHasRefs = await hasRemainingPendingReferences(id, urlCandidates)
    if (stillHasRefs) {
      throw new Error("MEDIA_ASSET_IN_USE")
    }
    await prisma.$transaction(async (tx) => {
      await assertNoBlockingIncompleteDrafts(
        tx,
        canonicalUrl,
        asset.publicUrl,
        "MEDIA_ASSET_IN_USE"
      )
    })
  } catch (error) {
    const fallbackStatus: MediaAssetStatus =
      affectedArticleCount === 0 && initialStatus !== "DELETE_FAILED"
        ? "TRASHED"
        : "DELETE_FAILED"
    await revertClaimedDeletingStatus({
      id,
      remoteVersion,
      claimTime,
      targetStatus: fallbackStatus,
    }).catch(() => undefined)
    throw error
  }

  let unlinkRes: {
    assetId: string
    pool: string
    status: "REMOVED"
    version: number
  }
  try {
    unlinkRes = await client.unlinkAsset(id, remoteVersion)
  } catch (error) {
    const normalized = normalizePurgeWorkerError(error)
    const explicitRejected = isExplicitPreUnlinkRejection(normalized.message)
    const revertTargetStatus: MediaAssetStatus =
      explicitRejected &&
      affectedArticleCount === 0 &&
      initialStatus !== "DELETE_FAILED"
        ? "TRASHED"
        : "DELETE_FAILED"

    const revertedCount = await revertClaimedDeletingStatus({
      id,
      remoteVersion,
      claimTime,
      targetStatus: revertTargetStatus,
    })

    if (revertedCount === 0) {
      const latest = await prisma.mediaAsset.findUnique({ where: { id } })
      if (latest?.status === "DELETED") {
        return {
          assetId: id,
          status: "DELETED",
          affectedArticleCount,
        }
      }
      if (
        latest &&
        (latest.status === "ACTIVE" || latest.remoteVersion > remoteVersion)
      ) {
        throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
      }
    }

    if (explicitRejected) {
      throw normalized
    }

    return {
      assetId: id,
      status: "DELETE_FAILED",
      affectedArticleCount,
    }
  }

  const tombstoneUpdatedCount = await runWithConflictRetry(() =>
    prisma.$transaction(async (tx) =>
      writeDeletedTombstone(tx, {
        id,
        asset,
        expectedVersion: remoteVersion,
        nextRemoteVersion: unlinkRes.version,
        claimTime,
      })
    )
  )

  if (tombstoneUpdatedCount === 0) {
    const latest = await prisma.mediaAsset.findUnique({ where: { id } })
    if (latest?.status !== "DELETED") {
      throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
    }
  }

  return {
    assetId: id,
    status: "DELETED",
    affectedArticleCount,
  }
}

export async function deleteMediaAsset(
  id: string,
  editorUserId: string,
  options?: { purge?: boolean }
): Promise<DeleteMediaResult> {
  const client = getRemoteMediaClient()

  if (!options?.purge) {
    let remoteAsset
    try {
      remoteAsset = await client.trashAsset(id)
    } catch (error) {
      throw normalizeMediaServiceError(error)
    }

    await runWithConflictRetry(() =>
      prisma.$transaction(async (tx) => {
        await upsertProjectedMediaAsset(tx, remoteAsset)
      })
    )

    return {
      assetId: id,
      status: "TRASHED",
      affectedArticleCount: 0,
    }
  }

  // 1. Re-fetch authoritative remote state and require TRASHED.
  let remoteAsset
  try {
    remoteAsset = await client.getAsset(id)
  } catch (error) {
    throw normalizePurgeWorkerError(error)
  }

  if (isRemoteRemovedStatus(remoteAsset.status)) {
    const projectedDeleted = await runWithConflictRetry(() =>
      prisma.$transaction(async (tx) =>
        upsertProjectedMediaAsset(tx, remoteAsset)
      )
    )
    if (!projectedDeleted) {
      return {
        assetId: id,
        status: "DELETED",
        affectedArticleCount: 0,
      }
    }
    return finalizeRemotePurgedAsset({
      id,
      asset: projectedDeleted,
      expectedVersion: Math.max(
        projectedDeleted.remoteVersion,
        remoteAsset.version - 1
      ),
      claimTime: null,
      editorUserId,
    })
  }

  if (remoteAsset.status === "ACTIVE") {
    throw new Error("MEDIA_ASSET_NOT_TRASHED")
  }

  if (remoteAsset.status !== "TRASHED") {
    throw new Error("MEDIA_ASSET_NOT_AVAILABLE")
  }

  // 2. Project authoritative remote state locally.
  const projectedAsset = await runWithConflictRetry(() =>
    prisma.$transaction(async (tx) =>
      upsertProjectedMediaAsset(tx, remoteAsset)
    )
  )
  if (!projectedAsset) {
    throw new Error("MEDIA_ASSET_NOT_FOUND")
  }

  const claimNow = new Date()
  const staleCutoff = new Date(claimNow.getTime() - REMOTE_DELETING_LEASE_MS)
  if (projectedAsset.status === "DELETED") {
    return finalizeRemotePurgedAsset({
      id,
      asset: projectedAsset,
      expectedVersion: Math.max(
        projectedAsset.remoteVersion,
        remoteAsset.version - 1
      ),
      claimTime: null,
      editorUserId,
    })
  }
  if (projectedAsset.status === "ACTIVE") {
    throw new Error("MEDIA_ASSET_NOT_TRASHED")
  }
  if (projectedAsset.remoteVersion !== remoteAsset.version) {
    throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
  }
  if (
    projectedAsset.status === "DELETING" &&
    projectedAsset.updatedAt > staleCutoff
  ) {
    throw new Error("MEDIA_ASSET_NOT_AVAILABLE")
  }

  // 3. Validate all linked articles can be rewritten BEFORE claiming DELETING.
  const linkedArticles = await prisma.article.findMany({
    where: {
      mediaReferences: {
        some: {
          mediaAssetId: id,
        },
      },
    },
    select: articleForMediaSelect,
  })
  await buildArticleRewrites(projectedAsset, linkedArticles)
  const expectedArticleIds = new Set(linkedArticles.map((a) => a.id))
  const expectedVersionByArticleId = new Map(
    linkedArticles.map((a) => [a.id, a.version])
  )
  const canonicalUrl = canonicalizeAssetUrl(projectedAsset.publicUrl)
  const urlCandidates = canonicalUrl.endsWith("://")
    ? [canonicalUrl]
    : [canonicalUrl, `${canonicalUrl}/`]

  // 4. Claim local projection -> DELETING bound to remoteAsset.version, blocking
  //    concurrent article saves from adding references while cleanup runs.
  const claimTime = new Date()
  const claimStaleCutoff = new Date(
    claimTime.getTime() - REMOTE_DELETING_LEASE_MS
  )

  await prisma.$transaction(async (tx) => {
    const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
      updateMany?: typeof tx.mediaAsset.updateMany
    }
    if (typeof txMedia.updateMany === "function") {
      const claimed = await txMedia.updateMany({
        where: {
          id,
          remoteVersion: remoteAsset.version,
          OR: [
            { status: { in: ["TRASHED", "DELETE_FAILED"] } },
            {
              status: "DELETING",
              updatedAt: { lte: claimStaleCutoff },
            },
          ],
        },
        data: { status: "DELETING", updatedAt: claimTime },
      })
      if (claimed.count === 0) {
        throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
      }
    } else {
      await tx.mediaAsset.update({
        where: { id },
        data: { status: "DELETING", updatedAt: claimTime },
      })
    }

    const txWithOptional = tx as Prisma.TransactionClient & {
      articleMediaReference?: Prisma.TransactionClient["articleMediaReference"]
      unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
      article?: Prisma.TransactionClient["article"]
    }

    if (txWithOptional.articleMediaReference?.findMany) {
      const currentRefs = await txWithOptional.articleMediaReference.findMany({
        where: { mediaAssetId: id },
        select: { articleId: true },
      })
      for (const ref of currentRefs) {
        if (!expectedArticleIds.has(ref.articleId)) {
          throw new Error("ARTICLE_VERSION_CONFLICT")
        }
      }
      if (currentRefs.length > 0 && txWithOptional.article?.findMany) {
        const currentLinked = await txWithOptional.article.findMany({
          where: { id: { in: currentRefs.map((ref) => ref.articleId) } },
          select: articleForMediaSelect,
        })
        for (const currentArticle of currentLinked ?? []) {
          const expectedVersion = expectedVersionByArticleId.get(
            currentArticle.id
          )
          if (
            typeof expectedVersion === "string" &&
            currentArticle.version !== expectedVersion
          ) {
            await buildArticleRewrites(projectedAsset, [currentArticle])
          }
        }
      }
    }

    if (txWithOptional.unresolvedMediaReference?.findMany) {
      const unresolved = await txWithOptional.unresolvedMediaReference.findMany(
        {
          where: { publicUrl: { in: urlCandidates } },
          select: { id: true },
          take: 1,
        }
      )
      if (unresolved.length > 0) {
        throw new Error("ARTICLE_VERSION_CONFLICT")
      }
    }

    await assertNoBlockingIncompleteDrafts(
      tx,
      canonicalUrl,
      projectedAsset.publicUrl,
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )
  })

  // 5. Clean linked articles in Blog first, verify 0 refs, then unlink remotely.
  return executeBlogFirstUnlink({
    client,
    id,
    asset: projectedAsset,
    remoteVersion: remoteAsset.version,
    claimTime,
    editorUserId,
    initialStatus: projectedAsset.status,
    canonicalUrl,
    urlCandidates,
  })
}

export async function retryMediaAssetDeletion(
  id: string,
  editorUserId?: string
): Promise<DeleteMediaResult> {
  const client = getRemoteMediaClient()

  const asset = await prisma.mediaAsset.findUnique({
    where: { id },
  })
  if (!asset) {
    throw new Error("MEDIA_ASSET_NOT_FOUND")
  }

  const canonicalUrl = canonicalizeAssetUrl(asset.publicUrl)
  const urlCandidates = canonicalUrl.endsWith("://")
    ? [canonicalUrl]
    : [canonicalUrl, `${canonicalUrl}/`]

  if (asset.status === "DELETED") {
    return finalizeRemotePurgedAsset({
      id,
      asset,
      expectedVersion: asset.remoteVersion,
      claimTime: null,
      editorUserId: editorUserId ?? null,
      requirePendingReferences: true,
    })
  }

  const nowCheck = new Date()
  const staleCutoff = new Date(nowCheck.getTime() - REMOTE_DELETING_LEASE_MS)
  const isRetryableLocalStatus =
    asset.status === "DELETE_FAILED" ||
    (asset.status === "DELETING" && asset.updatedAt <= staleCutoff)
  if (!isRetryableLocalStatus) {
    throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
  }

  let remoteAsset
  try {
    remoteAsset = await client.getAsset(id)
  } catch (error) {
    throw normalizePurgeWorkerError(error)
  }

  if (isRemoteRemovedStatus(remoteAsset.status)) {
    const projectedDeleted = await runWithConflictRetry(() =>
      prisma.$transaction(async (tx) =>
        upsertProjectedMediaAsset(tx, remoteAsset)
      )
    )
    return finalizeRemotePurgedAsset({
      id,
      asset: projectedDeleted ?? asset,
      expectedVersion: Math.max(asset.remoteVersion, remoteAsset.version - 1),
      claimTime: null,
      editorUserId: editorUserId ?? null,
    })
  }

  if (remoteAsset.status !== "TRASHED") {
    if (
      remoteAsset.status === "ACTIVE" &&
      remoteAsset.version > asset.remoteVersion
    ) {
      await prisma.$transaction(async (tx) => {
        await upsertProjectedMediaAsset(tx, remoteAsset)
      })
    }
    throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
  }

  if (remoteAsset.version !== asset.remoteVersion) {
    await runWithConflictRetry(() =>
      prisma.$transaction(async (tx) => {
        await upsertProjectedMediaAsset(tx, remoteAsset)
      })
    )
    throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
  }

  const linkedArticles = await prisma.article.findMany({
    where: {
      mediaReferences: {
        some: {
          mediaAssetId: id,
        },
      },
    },
    select: articleForMediaSelect,
  })
  await buildArticleRewrites(asset, linkedArticles)
  const expectedArticleIds = new Set(linkedArticles.map((a) => a.id))
  const expectedVersionByArticleId = new Map(
    linkedArticles.map((a) => [a.id, a.version])
  )

  const claimTime = new Date()
  const claimStaleCutoff = new Date(
    claimTime.getTime() - REMOTE_DELETING_LEASE_MS
  )

  await prisma.$transaction(async (tx) => {
    const txMedia = tx.mediaAsset as typeof tx.mediaAsset & {
      updateMany?: typeof tx.mediaAsset.updateMany
    }
    if (typeof txMedia.updateMany === "function") {
      const claimed = await txMedia.updateMany({
        where: {
          id,
          remoteVersion: remoteAsset.version,
          OR: [
            { status: "DELETE_FAILED" },
            {
              status: "DELETING",
              updatedAt: { lte: claimStaleCutoff },
            },
          ],
        },
        data: { status: "DELETING", updatedAt: claimTime },
      })
      if (claimed.count === 0) {
        throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
      }
    } else {
      await tx.mediaAsset.update({
        where: { id },
        data: { status: "DELETING", updatedAt: claimTime },
      })
    }

    const txOptional = tx as Prisma.TransactionClient & {
      articleMediaReference?: Prisma.TransactionClient["articleMediaReference"]
      unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
      article?: Prisma.TransactionClient["article"]
    }

    if (txOptional.articleMediaReference?.findMany) {
      const currentRefs = await txOptional.articleMediaReference.findMany({
        where: { mediaAssetId: id },
        select: { articleId: true },
      })
      for (const ref of currentRefs) {
        if (!expectedArticleIds.has(ref.articleId)) {
          throw new Error("MEDIA_ASSET_IN_USE")
        }
      }
      if (currentRefs.length > 0 && txOptional.article?.findMany) {
        const currentLinked = await txOptional.article.findMany({
          where: { id: { in: currentRefs.map((ref) => ref.articleId) } },
          select: articleForMediaSelect,
        })
        for (const currentArticle of currentLinked ?? []) {
          const expectedVersion = expectedVersionByArticleId.get(
            currentArticle.id
          )
          if (
            typeof expectedVersion === "string" &&
            currentArticle.version !== expectedVersion
          ) {
            await buildArticleRewrites(asset, [currentArticle])
          }
        }
      }
    }

    if (txOptional.unresolvedMediaReference?.count) {
      const unresolvedCount = await txOptional.unresolvedMediaReference.count({
        where: { publicUrl: { in: urlCandidates } },
      })
      if (unresolvedCount > 0) {
        throw new Error("MEDIA_ASSET_IN_USE")
      }
    }

    await assertNoBlockingIncompleteDrafts(
      tx,
      canonicalUrl,
      asset.publicUrl,
      "MEDIA_ASSET_IN_USE"
    )
  })

  return executeBlogFirstUnlink({
    client,
    id,
    asset,
    remoteVersion: remoteAsset.version,
    claimTime,
    editorUserId: editorUserId ?? null,
    initialStatus: asset.status,
    canonicalUrl,
    urlCandidates,
  })
}
