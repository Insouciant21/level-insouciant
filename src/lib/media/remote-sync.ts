import type {
  MediaAsset as MediaAssetRecord,
  MediaAssetStatus,
  Prisma,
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
import { prisma } from "@/lib/prisma"

const AUTO_SYNC_MIN_INTERVAL_MS = 5_000
const SYNC_STATE_ID = "default"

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
  const createdAt = new Date(dto.createdAt)
  const updatedAt = new Date(dto.updatedAt)
  const trashedAt = dto.trashedAt ? new Date(dto.trashedAt) : null
  const deletedAt = dto.deletedAt ? new Date(dto.deletedAt) : null

  const existing = await tx.mediaAsset.findUnique({
    where: { id: dto.id },
  })

  if (existing && existing.remoteVersion > dto.version) {
    return existing
  }

  const record = existing
    ? await tx.mediaAsset.update({
        where: { id: dto.id },
        data: {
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
          ...(options?.uploadedByUserId && !existing.uploadedByUserId
            ? { uploadedByUserId: options.uploadedByUserId }
            : {}),
        },
      })
    : await tx.mediaAsset.create({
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
          createdAt: Number.isNaN(createdAt.getTime()) ? now : createdAt,
          updatedAt: Number.isNaN(updatedAt.getTime()) ? now : updatedAt,
        },
      })

  // Resolve any UnresolvedMediaReference rows that pointed to this URL before projection arrived.
  const txWithUnresolved = tx as Prisma.TransactionClient & {
    unresolvedMediaReference?: Prisma.TransactionClient["unresolvedMediaReference"]
  }
  if (
    (mappedStatus === "ACTIVE" || mappedStatus === "TRASHED") &&
    txWithUnresolved.unresolvedMediaReference?.findMany
  ) {
    const candidates = buildCanonicalUrlCandidates(dto.publicUrl)
    if (candidates.length > 0) {
      const unresolved = await txWithUnresolved.unresolvedMediaReference.findMany({
        where: {
          publicUrl: { in: candidates },
        },
      })

      for (const ref of unresolved) {
        const claimed =
          await txWithUnresolved.unresolvedMediaReference.deleteMany({
            where: { id: ref.id },
          })
        if (claimed && typeof claimed.count === "number" && claimed.count === 0) {
          continue
        }
        await tx.articleMediaReference.upsert({
          where: {
            articleId_mediaAssetId: {
              articleId: ref.articleId,
              mediaAssetId: record.id,
            },
          },
          create: {
            articleId: ref.articleId,
            mediaAssetId: record.id,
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
  }

  return record
}

async function runIncrementalSync(maxPages: number): Promise<SyncRemoteMediaResult> {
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

    await prisma.$transaction(async (tx) => {
      for (const event of batch.events) {
        if (event.payload) {
          await upsertProjectedMediaAsset(tx, event.payload)
        } else if (event.eventType === "PURGED") {
          const existing = await tx.mediaAsset.findUnique({
            where: { id: event.assetId },
          })
          if (existing && existing.remoteVersion <= event.assetVersion) {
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
        }
      }

      const nextSeq = Math.max(cursor, batch.nextSeq)
      await tx.mediaSyncState.upsert({
        where: { id: SYNC_STATE_ID },
        create: {
          id: SYNC_STATE_ID,
          lastSeq: nextSeq,
          lastSyncedAt: now,
        },
        update: {
          lastSeq: nextSeq,
          lastSyncedAt: now,
        },
      })
    })

    cursor = Math.max(cursor, batch.nextSeq)
    syncedEvents += batch.events.length
    hasMore = batch.hasMore
    lastSyncedAt = now

    if (!batch.hasMore || batch.events.length === 0) {
      break
    }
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
