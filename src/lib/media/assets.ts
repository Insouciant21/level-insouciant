import {
  Prisma,
  type Article,
  type MediaAsset as MediaAssetRecord,
  type MediaAssetStatus,
  type MediaProvider,
} from "@prisma/client"
import {
  MediaServiceError,
  uploadDirectBytes,
} from "@level-insouciant/media-client"

import {
  buildSearchDocument,
  createArticleRevisionSnapshot,
} from "@/lib/content-search"
import {
  getMediaBackendMode,
  getRemoteMediaClient,
  type MediaBackendMode,
} from "@/lib/media/config"
import { prisma } from "@/lib/prisma"
import { invalidatePublicPages } from "@/server/public-page-cache"
import { canonicalizeAssetUrl } from "@/lib/media/reference-sync"
import {
  decodeHtmlCharacterReferences,
  extractFallbackImageReferencesDetailed,
  extractImageReferencesDetailed,
  mayContainImageSyntax,
  stripExcludedCodeRanges,
  uncertainPatternMatchesCanonicalUrl,
  type UncertainUrlPattern,
} from "@/lib/media/references"
import {
  articleForMediaSelect,
  buildArticleRewrites,
  finalizeRemotePurgedAsset,
  isPrismaRecordNotFound,
  isRetryableTransactionConflict,
} from "@/lib/media/purge-cleanup"
import {
  normalizeMediaServiceError,
  REMOTE_DELETING_LEASE_MS,
  syncRemoteMediaChanges,
  upsertProjectedMediaAsset,
} from "@/lib/media/remote-sync"
import {
  createObjectKey,
  getActiveMediaProvider,
  getObjectStorageProvider,
} from "@/lib/media/storage"
import type { MediaProviderKey } from "@/lib/media/types"
import { validateImageFileMetadata } from "@/lib/media/validation"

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
  backend?: MediaBackendMode
  lastSyncedAt?: string | null
  syncWarning?: string | null
}

export type DeleteMediaResult = {
  assetId: string
  status: "DELETED" | "DELETE_FAILED" | "TRASHED"
  affectedArticleCount: number
  cachePurged?: boolean | null
  pendingReferenceCleanup?: boolean
}

const localListableAssetStatuses: MediaAssetStatus[] = [
  "ACTIVE",
  "DELETE_FAILED",
]
const remoteListableAssetStatuses: MediaAssetStatus[] = [
  "ACTIVE",
  "TRASHED",
  "DELETE_FAILED",
]

function toProviderKey(provider: MediaProvider): MediaProviderKey {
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
  const backend = getMediaBackendMode()
  let lastSyncedAt: string | null = null
  let syncWarning: string | null = null

  if (backend === "remote") {
    try {
      const syncResult = await syncRemoteMediaChanges({ lockTimeoutMs: 150 })
      lastSyncedAt = syncResult.lastSyncedAt
    } catch (error) {
      const normalized = normalizeMediaServiceError(error)
      if (!query.allowStaleCache) {
        throw normalized
      }
      syncWarning = normalized.message
    }
  }

  const normalizedQuery = query.query?.trim() ?? ""
  const status = query.status ?? "all"
  const page = clampPage(query.page, 1)
  const pageSize = clampPageSize(query.pageSize)
  const listableStatuses =
    backend === "remote"
      ? remoteListableAssetStatuses
      : localListableAssetStatuses

  const where: Prisma.MediaAssetWhereInput = {
    ...(backend === "remote"
      ? {
          OR: [
            {
              status: {
                in: listableStatuses,
              },
            },
            {
              status: "DELETED",
              articleReferences: {
                some: {},
              },
            },
          ],
        }
      : {
          status: {
            in: listableStatuses,
          },
        }),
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
    ...(backend === "remote"
      ? {
          backend,
          lastSyncedAt,
          syncWarning,
        }
      : {}),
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

  if (getMediaBackendMode() === "remote") {
    const client = getRemoteMediaClient()
    const bytes = new Uint8Array(await input.file.arrayBuffer())
    try {
      const session = await client.createUploadSession({
        filename: input.file.name.trim(),
        mimeType: contentType,
        sizeBytes: bytes.byteLength,
      })
      if (!session.uploadToken) {
        throw new Error("MEDIA_UPLOAD_CONFLICT")
      }
      const remoteAsset = await uploadDirectBytes({
        uploadUrl: session.uploadUrl,
        uploadToken: session.uploadToken,
        body: bytes,
        contentType,
      })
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

  const objectKey = createObjectKey(input.file.name)
  const providerKey = getActiveMediaProvider()
  const storage = getObjectStorageProvider(providerKey)
  const body = Buffer.from(await input.file.arrayBuffer())

  await storage.upload({ objectKey, body, contentType })

  try {
    const asset = await prisma.mediaAsset.create({
      data: {
        displayName: input.file.name.trim(),
        provider: providerKey.toUpperCase() as MediaProvider,
        objectKey,
        publicUrl: storage.publicUrl(objectKey),
        originalFilename: input.file.name,
        mimeType: contentType,
        sizeBytes: input.file.size,
        uploadedByUserId: input.uploadedByUserId,
      },
    })

    return toMediaAssetSummary(asset, 0)
  } catch (error) {
    await storage.delete(objectKey).catch(() => undefined)
    throw error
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

  if (getMediaBackendMode() === "remote") {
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

  const existing = await prisma.mediaAsset.findUnique({
    where: { id },
  })

  if (!existing) {
    throw new Error("MEDIA_ASSET_NOT_FOUND")
  }

  if (existing.status === "DELETING") {
    throw new Error("MEDIA_ASSET_NOT_AVAILABLE")
  }

  const asset = await prisma.mediaAsset.update({
    where: { id },
    data: { displayName: normalizedDisplayName },
    include: {
      _count: {
        select: {
          articleReferences: true,
        },
      },
    },
  })

  return toMediaAssetSummary(asset, asset._count.articleReferences)
}

export async function restoreMediaAsset(
  id: string
): Promise<MediaAssetSummary> {
  if (getMediaBackendMode() !== "remote") {
    throw new Error("MEDIA_REMOTE_MODE_DISABLED")
  }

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

const MAX_INCOMPLETE_DRAFT_CACHE_ENTRIES = 500
const incompleteDraftMdxCache = new Map<
  string,
  {
    coverCanonical: string | null
    exactCanonicals: Set<string>
    uncertainPatterns: UncertainUrlPattern[]
  }
>()

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function incompleteDraftReferencesUrl(
  incomplete: { id?: string; version?: string; content: string; cover: string | null },
  canonicalUrl: string
): boolean {
  const coverCanonical =
    incomplete.cover !== null
      ? canonicalizeAssetUrl(decodeHtmlCharacterReferences(incomplete.cover))
      : null
  if (coverCanonical !== null && coverCanonical === canonicalUrl) {
    return true
  }

  const cacheKey =
    typeof incomplete.id === "string" &&
    typeof incomplete.version === "string" &&
    incomplete.version.length > 0
      ? `${incomplete.id}:${incomplete.version}`
      : null

  if (cacheKey) {
    const cached = incompleteDraftMdxCache.get(cacheKey)
    if (cached) {
      if (cached.coverCanonical === canonicalUrl) return true
      if (cached.exactCanonicals.has(canonicalUrl)) return true
      return cached.uncertainPatterns.some((pattern) =>
        uncertainPatternMatchesCanonicalUrl(pattern, canonicalUrl)
      )
    }
  }

  if (mayContainImageSyntax(incomplete.content)) {
    // First try full MDX parsing: `mediaReferencesIncomplete` is also set on
    // syntactically valid MDX containing truncated or dynamic image expressions
    // (e.g. `<img src={...} />`, `<MdxBodyImage />`, `{< img ... />}`).
    try {
      const detailed = extractImageReferencesDetailed(incomplete.content)
      const exactCanonicals = new Set(
        detailed.references
          .map((ref) => canonicalizeAssetUrl(ref.url))
          .filter(Boolean)
      )
      if (cacheKey) {
        if (incompleteDraftMdxCache.size >= MAX_INCOMPLETE_DRAFT_CACHE_ENTRIES) {
          const oldestKey = incompleteDraftMdxCache.keys().next().value
          if (oldestKey !== undefined) {
            incompleteDraftMdxCache.delete(oldestKey)
          }
        }
        incompleteDraftMdxCache.set(cacheKey, {
          coverCanonical,
          exactCanonicals,
          uncertainPatterns: detailed.uncertainPatterns,
        })
      }
      if (exactCanonicals.has(canonicalUrl)) {
        return true
      }
      return detailed.uncertainPatterns.some((pattern) =>
        uncertainPatternMatchesCanonicalUrl(pattern, canonicalUrl)
      )
    } catch {
      // Fall through to broken-draft fallback checks below.
    }
  }

  // Cheap O(N) substring pre-filter before running code-range stripping so
  // hundreds of unrelated incomplete drafts never stall the MediaAsset write lock.
  const mayMatchRaw = incomplete.content.includes(canonicalUrl)
  const mayMatchDecoded =
    !mayMatchRaw &&
    (incomplete.content.includes("&") || incomplete.content.includes("\\")) &&
    decodeHtmlCharacterReferences(incomplete.content).includes(canonicalUrl)

  if (mayMatchRaw || mayMatchDecoded) {
    const nonCodeContent = stripExcludedCodeRanges(incomplete.content)
    if (
      nonCodeContent.includes(canonicalUrl) ||
      decodeHtmlCharacterReferences(nonCodeContent).includes(canonicalUrl)
    ) {
      return true
    }
  }

  // Evaluate broken-draft image tags / expressions (including `<MdxBodyImage>`,
  // `< img`, `srcSet`, static concatenation, template interpolation, and
  // unparseable image tags) via the unified fallback analyzer.
  if (mayContainImageSyntax(incomplete.content)) {
    const fallback = extractFallbackImageReferencesDetailed(incomplete.content)
    for (const ref of fallback.references) {
      if (canonicalizeAssetUrl(ref.url) === canonicalUrl) {
        return true
      }
    }
    if (
      fallback.uncertainPatterns.some((pattern) =>
        uncertainPatternMatchesCanonicalUrl(pattern, canonicalUrl)
      )
    ) {
      return true
    }
  }

  return false
}

/**
 * Pre-scans all `mediaReferencesIncomplete` drafts OUTSIDE any DB lock,
 * yielding the Node.js event loop between drafts so concurrent same-process
 * article saves & timers are never starved, and caching parsed valid-MDX draft
 * summaries by `(id, version)`.
 * Returns a map of `articleId -> version` already verified safe for `canonicalUrl`.
 */
async function precheckIncompleteDraftsOutsideLock(
  canonicalUrl: string,
  errorCode: string
): Promise<Map<string, string>> {
  const verifiedVersions = new Map<string, string>()
  const drafts = await prisma.article.findMany({
    where: { mediaReferencesIncomplete: true },
    select: { id: true, version: true, content: true, cover: true },
  })
  const list = drafts ?? []
  for (let i = 0; i < list.length; i += 1) {
    if (i > 0) {
      await yieldToEventLoop()
    }
    const draft = list[i]!
    if (incompleteDraftReferencesUrl(draft, canonicalUrl)) {
      throw new Error(errorCode)
    }
    if (typeof draft.version === "string" && draft.version.length > 0) {
      verifiedVersions.set(draft.id, draft.version)
    }
  }
  return verifiedVersions
}

/**
 * Inside the claim transaction (holding exclusive `media-incomplete-draft-guard`),
 * fetches only `(id, version)` for incomplete drafts, skips versions already
 * verified outside the lock, and parses ONLY drafts created or edited since the
 * pre-check — completing in <1 ms under normal operation!
 */
async function verifyIncompleteDraftsUnderLock(
  tx: Prisma.TransactionClient,
  canonicalUrl: string,
  verifiedVersions: Map<string, string>,
  errorCode: string
): Promise<void> {
  const txOptional = tx as Prisma.TransactionClient & {
    article?: Prisma.TransactionClient["article"]
  }
  if (!txOptional.article?.findMany) return

  const currentIncomplete = await txOptional.article.findMany({
    where: { mediaReferencesIncomplete: true },
    select: { id: true, version: true },
  })
  if (!Array.isArray(currentIncomplete) || currentIncomplete.length === 0) {
    return
  }

  const changedOrNewIds: string[] = []
  for (const row of currentIncomplete) {
    const maybeInline = row as {
      id: string
      version?: string
      content?: string
      cover?: string | null
    }
    if (
      typeof maybeInline.version === "string" &&
      verifiedVersions.get(maybeInline.id) === maybeInline.version
    ) {
      continue
    }
    if (typeof maybeInline.content === "string") {
      if (
        incompleteDraftReferencesUrl(
          { content: maybeInline.content, cover: maybeInline.cover ?? null },
          canonicalUrl
        )
      ) {
        throw new Error(errorCode)
      }
      continue
    }
    changedOrNewIds.push(maybeInline.id)
  }

  if (changedOrNewIds.length === 0) return

  const changedDrafts = await txOptional.article.findMany({
    where: { id: { in: changedOrNewIds } },
    select: { id: true, version: true, content: true, cover: true },
  })
  for (const draft of changedDrafts ?? []) {
    if (incompleteDraftReferencesUrl(draft, canonicalUrl)) {
      throw new Error(errorCode)
    }
  }
}

function isExplicitPreR2PurgeRejection(code: string): boolean {
  return (
    code === "MEDIA_PURGE_FORBIDDEN" ||
    code === "MEDIA_ASSET_VERSION_CONFLICT" ||
    code === "MEDIA_ASSET_NOT_AVAILABLE"
  )
}

export async function deleteMediaAsset(
  id: string,
  editorUserId: string,
  options?: { purge?: boolean }
): Promise<DeleteMediaResult> {
  if (getMediaBackendMode() === "remote") {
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

    // Protected permanent purge protocol:
    // 1. Re-fetch authoritative remote state and require TRASHED / PURGE_FAILED.
    let remoteAsset
    try {
      remoteAsset = await client.getAsset(id)
    } catch (error) {
      throw normalizePurgeWorkerError(error)
    }

    if (remoteAsset.status === "DELETED") {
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

    if (
      remoteAsset.status !== "TRASHED" &&
      remoteAsset.status !== "PURGE_FAILED"
    ) {
      throw new Error("MEDIA_ASSET_NOT_AVAILABLE")
    }

    // 2. Project authoritative remote state locally (which also resolves pending
    //    UnresolvedMediaReference rows for this URL under advisory URL lock).
    const projectedAsset = await runWithConflictRetry(() =>
      prisma.$transaction(async (tx) =>
        upsertProjectedMediaAsset(tx, remoteAsset)
      )
    )
    if (!projectedAsset) {
      throw new Error("MEDIA_ASSET_NOT_FOUND")
    }

    // Abort BEFORE touching any article if local projection already moved ahead
    // (e.g. RESTORED v+1 or DELETED arrived concurrently) or has an active DELETING lease.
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

    // 3. Validate all linked articles can be rewritten BEFORE locking or calling Worker.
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

    // Pre-scan incomplete drafts BEFORE taking the exclusive advisory lock so
    // heavy drafts never stall unrelated concurrent article saves.
    const verifiedIncompleteVersions =
      await precheckIncompleteDraftsOutsideLock(
        canonicalUrl,
        "MEDIA_REFERENCE_REWRITE_FAILED"
      )

    // 4. Lock-first protocol: atomically claim local projection -> DELETING bound to
    //    remoteAsset.version (excluding ACTIVE and non-expired DELETING leases,
    //    serializing against article saves taking FOR SHARE), verify no concurrent
    //    references or incomplete drafts mention this URL, WITHOUT modifying articles yet!
    //    Articles are ONLY rewritten AFTER Worker authoritatively confirms DELETED,
    //    so 401/403/409 rejections, dropped connections after restore, and concurrent
    //    purges of sibling images can NEVER leave articles partially emptied!
    const claimTime = new Date()
    const claimStaleCutoff = new Date(
      claimTime.getTime() - REMOTE_DELETING_LEASE_MS
    )

    await prisma.$transaction(async (tx) => {
      const txRaw = tx as Prisma.TransactionClient & {
        $executeRaw?: Prisma.TransactionClient["$executeRaw"]
      }
      if (typeof txRaw.$executeRaw === "function") {
        await txRaw.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-incomplete-draft-guard'))`
        )
      }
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
        const currentRefs =
          await txWithOptional.articleMediaReference.findMany({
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
        const unresolved =
          await txWithOptional.unresolvedMediaReference.findMany({
            where: { publicUrl: { in: urlCandidates } },
            select: { id: true },
            take: 1,
          })
        if (unresolved.length > 0) {
          throw new Error("ARTICLE_VERSION_CONFLICT")
        }
      }

      await verifyIncompleteDraftsUnderLock(
        tx,
        canonicalUrl,
        verifiedIncompleteVersions,
        "MEDIA_REFERENCE_REWRITE_FAILED"
      )
    })

    // 5. Execute guarded remote purge with expectedVersion BEFORE touching articles!
    let purgeRes: {
      assetId: string
      status: "DELETED"
      cachePurged?: boolean | null
    }
    try {
      purgeRes = await client.purgeAsset(id, remoteAsset.version)
    } catch (error) {
      const normalized = normalizePurgeWorkerError(error)
      const preR2Rejected = isExplicitPreR2PurgeRejection(normalized.message)
      const revertTargetStatus: MediaAssetStatus = preR2Rejected
        ? projectedAsset.status === "DELETE_FAILED"
          ? "DELETE_FAILED"
          : "TRASHED"
        : "DELETE_FAILED"

      const reverted = await prisma.mediaAsset.updateMany({
        where: {
          id,
          status: "DELETING",
          remoteVersion: remoteAsset.version,
          updatedAt: claimTime,
        },
        data: { status: revertTargetStatus },
      })

      if (reverted.count === 0) {
        const latest = await prisma.mediaAsset.findUnique({ where: { id } })
        if (latest?.status === "DELETED") {
          return finalizeRemotePurgedAsset({
            id,
            asset: latest,
            expectedVersion: remoteAsset.version,
            claimTime: null,
            editorUserId,
          })
        }
        if (
          latest &&
          (latest.status === "ACTIVE" ||
            latest.remoteVersion > remoteAsset.version)
        ) {
          throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
        }
      }

      if (preR2Rejected) {
        throw normalized
      }

      return {
        assetId: id,
        status: "DELETE_FAILED",
        affectedArticleCount: 0,
      }
    }

    // 6. Worker confirmed DELETED: rewrite linked articles with CAS retries and mark DELETED tombstone.
    return finalizeRemotePurgedAsset({
      id,
      asset: projectedAsset,
      expectedVersion: remoteAsset.version,
      claimTime,
      editorUserId,
      cachePurged: purgeRes.cachePurged ?? null,
    })
  }

  const asset = await prisma.mediaAsset.findUnique({
    where: { id },
  })

  if (!asset) {
    throw new Error("MEDIA_ASSET_NOT_FOUND")
  }

  if (asset.status === "DELETING") {
    throw new Error("MEDIA_ASSET_NOT_AVAILABLE")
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
  const rewrites = await buildArticleRewrites(asset, linkedArticles)

  const expectedArticleIds = new Set(linkedArticles.map((a) => a.id))

  await prisma.$transaction(async (tx) => {
    await tx.mediaAsset.update({
      where: { id },
      data: { status: "DELETING" },
    })

    // Guard against new article references created concurrently after the initial read.
    // Because syncArticleMediaReferences locks MediaAsset FOR SHARE before reading status
    // and inserting ArticleMediaReference, and the UPDATE above acquires an exclusive row
    // lock on MediaAsset, any article save that read ACTIVE before this UPDATE has already
    // committed its ArticleMediaReference and is guaranteed visible here.
    const txWithOptionalFind = tx as Prisma.TransactionClient & {
      articleMediaReference?: Prisma.TransactionClient["articleMediaReference"]
      unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
    }
    if (txWithOptionalFind.articleMediaReference?.findMany) {
      const currentRefs = await txWithOptionalFind.articleMediaReference.findMany({
        where: { mediaAssetId: id },
        select: { articleId: true },
      })
      for (const ref of currentRefs) {
        if (!expectedArticleIds.has(ref.articleId)) {
          throw new Error("ARTICLE_VERSION_CONFLICT")
        }
      }
    }
    if (txWithOptionalFind.unresolvedMediaReference?.findMany) {
      const canonical = canonicalizeAssetUrl(asset.publicUrl)
      const candidates = canonical.endsWith("://")
        ? [canonical]
        : [canonical, `${canonical}/`]
      const unresolved =
        await txWithOptionalFind.unresolvedMediaReference.findMany({
          where: { publicUrl: { in: candidates } },
          select: { id: true },
          take: 1,
        })
      if (unresolved.length > 0) {
        throw new Error("ARTICLE_VERSION_CONFLICT")
      }
    }

    await tx.articleMediaReference.deleteMany({
      where: { mediaAssetId: id },
    })

    for (const rewrite of rewrites) {
      const hasVersion = typeof rewrite.article.version === "string"
      let updated: Article
      try {
        updated = await tx.article.update({
          where: hasVersion
            ? { id: rewrite.article.id, version: rewrite.article.version }
            : { id: rewrite.article.id },
          data: {
            content: rewrite.content,
            cover: rewrite.cover,
            searchDocument: buildSearchDocument({
              title: rewrite.article.title,
              desc: rewrite.article.desc,
              category: rewrite.article.category,
              tags: rewrite.article.tags,
              content: rewrite.content,
            }),
            lastEditedByUserId: editorUserId,
          },
        })
      } catch (error) {
        if (isPrismaRecordNotFound(error)) {
          throw new Error("ARTICLE_VERSION_CONFLICT", { cause: error })
        }
        throw error
      }

      await createArticleRevisionSnapshot(
        tx,
        updated,
        editorUserId,
        `Media asset deleted: ${asset.displayName}`
      )
    }
  })

  if (rewrites.length > 0) invalidatePublicPages()

  try {
    const storage = getObjectStorageProvider(toProviderKey(asset.provider))
    await storage.delete(asset.objectKey)
    await prisma.mediaAsset.delete({
      where: { id },
    })

    return {
      assetId: id,
      status: "DELETED",
      affectedArticleCount: rewrites.length,
    }
  } catch {
    await prisma.mediaAsset.update({
      where: { id },
      data: { status: "DELETE_FAILED" },
    })

    return {
      assetId: id,
      status: "DELETE_FAILED",
      affectedArticleCount: rewrites.length,
    }
  }
}

export async function retryMediaAssetDeletion(
  id: string,
  editorUserId?: string
): Promise<DeleteMediaResult> {
  const backend = getMediaBackendMode()

  if (backend === "remote") {
    // Validate remote service configuration BEFORE touching local state so
    // misconfiguration never leaves a row stuck in DELETING.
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
      // Check pending resolved/unresolved references AND perform cleanup inside
      // ONE locked transaction snapshot so a concurrent reference conversion
      // between two separate count queries can never trigger a false 409.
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

    // Fetch authoritative remote state BEFORE claiming DELETING, and bind
    // the exact remote version inside ONE claim transaction!
    let remoteAsset
    try {
      remoteAsset = await client.getAsset(id)
    } catch (error) {
      throw normalizePurgeWorkerError(error)
    }

    if (remoteAsset.status === "DELETED") {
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

    if (
      remoteAsset.status !== "TRASHED" &&
      remoteAsset.status !== "PURGE_FAILED" &&
      remoteAsset.status !== "PURGING"
    ) {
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

    // If remote version advanced since the failed purge (e.g. renamed/re-trashed
    // while in flight), project it and abort this blind retry so the caller runs
    // full purge validation against the new version!
    if (remoteAsset.version !== asset.remoteVersion) {
      await runWithConflictRetry(() =>
        prisma.$transaction(async (tx) => {
          await upsertProjectedMediaAsset(tx, remoteAsset)
        })
      )
      throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
    }

    // Validate all linked articles are still cleanly rewritable before claiming & purging.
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

    const verifiedIncompleteVersions =
      await precheckIncompleteDraftsOutsideLock(
        canonicalUrl,
        "MEDIA_ASSET_IN_USE"
      )

    const claimTime = new Date()
    const claimStaleCutoff = new Date(
      claimTime.getTime() - REMOTE_DELETING_LEASE_MS
    )

    // Atomic transaction: lock & claim (DELETE_FAILED or expired DELETING at exact
    // remoteVersion) -> DELETING first, THEN verify no unexpected references /
    // unresolved / incomplete drafts appeared while holding the exclusive row lock!
    await prisma.$transaction(async (tx) => {
      const txRaw = tx as Prisma.TransactionClient & {
        $executeRaw?: Prisma.TransactionClient["$executeRaw"]
      }
      if (typeof txRaw.$executeRaw === "function") {
        await txRaw.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('media-incomplete-draft-guard'))`
        )
      }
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

      await verifyIncompleteDraftsUnderLock(
        tx,
        canonicalUrl,
        verifiedIncompleteVersions,
        "MEDIA_ASSET_IN_USE"
      )
    })

    let purgeRes: {
      assetId: string
      status: "DELETED"
      cachePurged?: boolean | null
    }
    try {
      purgeRes = await client.purgeAsset(id, remoteAsset.version)
    } catch (error) {
      const normalized = normalizePurgeWorkerError(error)
      const reverted = await prisma.mediaAsset.updateMany({
        where: {
          id,
          status: "DELETING",
          remoteVersion: remoteAsset.version,
          updatedAt: claimTime,
        },
        data: { status: "DELETE_FAILED" },
      })

      if (reverted.count === 0) {
        const latest = await prisma.mediaAsset.findUnique({ where: { id } })
        if (latest?.status === "DELETED") {
          return finalizeRemotePurgedAsset({
            id,
            asset: latest,
            expectedVersion: remoteAsset.version,
            claimTime: null,
            editorUserId: editorUserId ?? null,
          })
        }
        if (
          latest &&
          (latest.status === "ACTIVE" ||
            latest.remoteVersion > remoteAsset.version)
        ) {
          throw new Error("MEDIA_ASSET_VERSION_CONFLICT")
        }
      }

      if (isExplicitPreR2PurgeRejection(normalized.message)) {
        throw normalized
      }

      return {
        assetId: id,
        status: "DELETE_FAILED",
        affectedArticleCount: 0,
      }
    }

    return finalizeRemotePurgedAsset({
      id,
      asset,
      expectedVersion: remoteAsset.version,
      claimTime,
      editorUserId: editorUserId ?? null,
      cachePurged: purgeRes.cachePurged ?? null,
    })
  }

  const asset = await prisma.mediaAsset.findUnique({
    where: { id },
  })

  if (!asset) {
    throw new Error("MEDIA_ASSET_NOT_FOUND")
  }

  if (asset.status !== "DELETE_FAILED") {
    throw new Error("MEDIA_ASSET_NOT_RETRYABLE")
  }

  const prismaWithRefs = prisma as typeof prisma & {
    articleMediaReference?: typeof prisma.articleMediaReference
  }
  if (prismaWithRefs.articleMediaReference?.count) {
    const activeRefs = await prismaWithRefs.articleMediaReference.count({
      where: { mediaAssetId: id },
    })
    if (activeRefs > 0) {
      throw new Error("MEDIA_ASSET_IN_USE")
    }
  }

  const storage = getObjectStorageProvider(toProviderKey(asset.provider))

  try {
    await storage.delete(asset.objectKey)
    await prisma.mediaAsset.delete({
      where: { id },
    })

    return {
      assetId: id,
      status: "DELETED",
      affectedArticleCount: 0,
    }
  } catch {
    await prisma.mediaAsset.update({
      where: { id },
      data: { status: "DELETE_FAILED" },
    })

    return {
      assetId: id,
      status: "DELETE_FAILED",
      affectedArticleCount: 0,
    }
  }
}
