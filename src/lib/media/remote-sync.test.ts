import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MediaAssetDto } from "@level-insouciant/media-client"

import {
  listMediaAssets,
} from "@/lib/media/assets"
import {
  getMediaBackendMode,
  getRemoteMediaServiceConfig,
} from "@/lib/media/config"
import {
  completeRemoteUploadSession,
  createRemoteUploadSession,
  reconcilePendingUnresolvedReferences,
  resetRemoteSyncThrottleForTests,
  syncRemoteMediaChanges,
  upsertProjectedMediaAsset,
} from "@/lib/media/remote-sync"
import { prisma } from "@/lib/prisma"
import { buildMigrationPlan } from "../../../apps/media/scripts/migrate-from-pg.mjs"
import { diffPgAndRemoteAssets } from "../../../apps/media/scripts/reconcile-pg-d1.mjs"

vi.mock("@/lib/prisma", () => ({
  prisma: {
    mediaSyncState: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    mediaAsset: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    articleMediaReference: {
      upsert: vi.fn(),
      count: vi.fn(),
    },
    unresolvedMediaReference: {
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}))

const sampleDto: MediaAssetDto = {
  id: "asset-remote-1",
  displayName: "diagram.png",
  objectKey: "images/2026/12/diagram.png",
  publicUrl: "https://pic.moeblue.top/images/2026/12/diagram.png",
  originalFilename: "diagram.png",
  mimeType: "image/png",
  sizeBytes: 2048,
  etag: "etag-1",
  status: "ACTIVE",
  version: 2,
  createdBy: "tok-1",
  createdAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:01:00.000Z",
  trashedAt: null,
  deletedAt: null,
}

const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch

beforeEach(() => {
  vi.clearAllMocks()
  resetRemoteSyncThrottleForTests()
  process.env = { ...originalEnv }
  delete process.env.MEDIA_BACKEND
  delete process.env.MEDIA_SERVICE_URL
  delete process.env.MEDIA_SERVICE_TOKEN
})

afterEach(() => {
  process.env = originalEnv
  globalThis.fetch = originalFetch
})

describe("remote media backend config & projection sync", () => {
  it("defaults MEDIA_BACKEND to local and fails explicitly in remote mode without falling back", () => {
    expect(getMediaBackendMode()).toBe("local")

    process.env.MEDIA_BACKEND = "remote"
    expect(getMediaBackendMode()).toBe("remote")
    expect(() => getRemoteMediaServiceConfig()).toThrow(
      "MEDIA_SERVICE_UNAVAILABLE"
    )

    process.env.MEDIA_BACKEND = "invalid"
    expect(() => getMediaBackendMode()).toThrow("MEDIA_STORAGE_NOT_CONFIGURED")
  })

  it("skips stale versions and resolves UnresolvedMediaReference rows on projection upsert", async () => {
    const tx = {
      mediaAsset: {
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
      articleMediaReference: {
        upsert: vi.fn(),
      },
      unresolvedMediaReference: {
        findMany: vi.fn(),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    }

    // Stale event (remoteVersion 3 > incoming version 2) is skipped
    tx.mediaAsset.findUnique.mockResolvedValueOnce({
      id: sampleDto.id,
      remoteVersion: 3,
    })
    await upsertProjectedMediaAsset(tx as never, sampleDto)
    expect(tx.mediaAsset.update).not.toHaveBeenCalled()
    expect(tx.mediaAsset.create).not.toHaveBeenCalled()

    // New asset resolves pending UnresolvedMediaReference
    tx.mediaAsset.findUnique.mockResolvedValueOnce(null)
    tx.mediaAsset.create.mockResolvedValueOnce({
      id: sampleDto.id,
      publicUrl: sampleDto.publicUrl,
      status: "ACTIVE",
      remoteVersion: 2,
    })
    tx.unresolvedMediaReference.findMany.mockResolvedValueOnce([
      {
        id: "unres-1",
        articleId: "art-1",
        publicUrl: sampleDto.publicUrl,
        contentReferenceCount: 2,
        coverReference: true,
      },
    ])

    await upsertProjectedMediaAsset(tx as never, sampleDto)
    expect(tx.articleMediaReference.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          articleId_mediaAssetId: {
            articleId: "art-1",
            mediaAssetId: sampleDto.id,
          },
        },
        create: {
          articleId: "art-1",
          mediaAssetId: sampleDto.id,
          contentReferenceCount: 2,
          coverReference: true,
        },
      })
    )
    expect(tx.unresolvedMediaReference.deleteMany).toHaveBeenCalledWith({
      where: { id: "unres-1" },
    })
  })

  it("ingests paginated changes and marks DELETED tombstone without deleting local MediaAsset row", async () => {
    process.env.MEDIA_BACKEND = "remote"
    process.env.MEDIA_SERVICE_URL = "https://media.moeblue.top"
    process.env.MEDIA_SERVICE_TOKEN = "im_test_token"

    vi.mocked(prisma.mediaSyncState.findUnique).mockResolvedValue({
      id: "default",
      lastSeq: 5,
      lastSyncedAt: null,
      updatedAt: new Date(),
    })

    const tx = {
      mediaAsset: {
        findUnique: vi.fn().mockResolvedValue({
          id: sampleDto.id,
          remoteVersion: 2,
        }),
        create: vi.fn(),
        update: vi.fn().mockResolvedValue({
          id: sampleDto.id,
          status: "DELETED",
          remoteVersion: 3,
        }),
      },
      mediaSyncState: {
        upsert: vi.fn(),
      },
      articleMediaReference: { upsert: vi.fn() },
      unresolvedMediaReference: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn(),
      },
    }
    vi.mocked(prisma.$transaction).mockImplementation(async (cb) =>
      cb(tx as never)
    )

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            {
              seq: 6,
              assetId: sampleDto.id,
              assetVersion: 3,
              eventType: "PURGED",
              payload: {
                ...sampleDto,
                status: "DELETED",
                version: 3,
                deletedAt: "2026-12-25T11:00:00.000Z",
              },
              createdAt: "2026-12-25T11:00:00.000Z",
            },
          ],
          nextSeq: 6,
          hasMore: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    )

    const result = await syncRemoteMediaChanges({ force: true })
    expect(result).toMatchObject({
      skipped: false,
      syncedEvents: 1,
      lastSeq: 6,
      hasMore: false,
    })
    expect(tx.mediaAsset.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: sampleDto.id },
        data: expect.objectContaining({
          status: "DELETED",
          remoteVersion: 3,
        }),
      })
    )
    expect(tx.mediaSyncState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "default" },
        update: expect.objectContaining({ lastSeq: 6 }),
      })
    )
  })

  it("creates delegated upload sessions and verifies completion authoritatively", async () => {
    process.env.MEDIA_BACKEND = "remote"
    process.env.MEDIA_SERVICE_URL = "https://media.moeblue.top"
    process.env.MEDIA_SERVICE_TOKEN = "im_secret_server_token"

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              uploadId: "up-1",
              assetId: sampleDto.id,
              objectKey: sampleDto.objectKey,
              uploadUrl: "https://media.moeblue.top/api/v1/uploads/up-1",
              uploadToken: "up_short_lived",
              expiresAt: "2026-12-25T12:00:00.000Z",
              maxBytes: 52428800,
              expectedSize: 2048,
              mimeType: "image/png",
              originalFilename: "diagram.png",
              displayName: "diagram.png",
              status: "PENDING",
              errorCode: null,
            },
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              uploadId: "up-1",
              assetId: sampleDto.id,
              objectKey: sampleDto.objectKey,
              uploadUrl: "https://media.moeblue.top/api/v1/uploads/up-1",
              expiresAt: "2026-12-25T12:00:00.000Z",
              maxBytes: 52428800,
              expectedSize: 2048,
              mimeType: "image/png",
              originalFilename: "diagram.png",
              displayName: "diagram.png",
              status: "UPLOADING",
              errorCode: null,
            },
          }),
          { status: 200 }
        )
      )

    const session = await createRemoteUploadSession({
      filename: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 2048,
    })
    expect(session.uploadToken).toBe("up_short_lived")
    expect(JSON.stringify(session)).not.toContain("im_secret_server_token")

    await expect(
      completeRemoteUploadSession({
        uploadId: "up-1",
        uploadedByUserId: "admin-1",
      })
    ).rejects.toThrow("MEDIA_UPLOAD_NOT_COMPLETED")
  })

  it("generates idempotent D1 migration SQL and diffs PG vs remote assets", () => {
    const pgRows = [
      {
        id: "cm_1",
        displayName: "O'Brien's diagram.png",
        provider: "R2",
        objectKey: "images/2026/08/a.png",
        publicUrl: "https://pic.moeblue.top/images/2026/08/a.png",
        originalFilename: "O'Brien's diagram.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        status: "ACTIVE",
        createdAt: "2026-08-04T00:00:00.000Z",
        updatedAt: "2026-08-04T00:00:00.000Z",
      },
    ]

    const plan = buildMigrationPlan(pgRows)
    expect(plan.eligibleCount).toBe(1)
    expect(plan.sql).toContain("INSERT OR IGNORE INTO assets")
    expect(plan.sql).toContain("'O''Brien''s diagram.png'")
    expect(plan.sql).toContain("'cm_1'")

    expect(() =>
      buildMigrationPlan([{ ...pgRows[0], provider: "OSS" }])
    ).toThrow("Found non-R2 MediaAsset")

    const cleanDiff = diffPgAndRemoteAssets(pgRows, [
      {
        id: "cm_1",
        displayName: "O'Brien's diagram.png",
        objectKey: "images/2026/08/a.png",
        publicUrl: "https://pic.moeblue.top/images/2026/08/a.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        status: "ACTIVE",
      },
    ])
    expect(cleanDiff.missingInRemote).toEqual([])
    expect(cleanDiff.mismatched).toEqual([])
    expect(cleanDiff.extraInRemote).toEqual([])

    const renamedOrTrashedDiff = diffPgAndRemoteAssets(
      [{ ...pgRows[0], displayName: "new-name.png", status: "TRASHED" }],
      [
        {
          id: "cm_1",
          displayName: "old-name.png",
          objectKey: "images/2026/08/a.png",
          publicUrl: "https://pic.moeblue.top/images/2026/08/a.png",
          mimeType: "image/png",
          sizeBytes: 1234,
          status: "ACTIVE",
        },
        {
          id: "cm_extra",
          displayName: "extra.png",
          objectKey: "images/2026/08/extra.png",
          publicUrl: "https://pic.moeblue.top/images/2026/08/extra.png",
          mimeType: "image/png",
          sizeBytes: 99,
          status: "ACTIVE",
        },
      ]
    )
    expect(renamedOrTrashedDiff.mismatched).toHaveLength(1)
    expect(renamedOrTrashedDiff.mismatched[0]!.diffs).toEqual(
      expect.arrayContaining([
        expect.stringContaining("displayName:"),
        expect.stringContaining("status:"),
      ])
    )
    expect(renamedOrTrashedDiff.extraInRemote).toHaveLength(1)

    const drifted = diffPgAndRemoteAssets(pgRows, [])
    expect(drifted.missingInRemote).toHaveLength(1)
  })

  it("enforces monotonic remoteVersion conditional update, monotonic cursor, unresolved sweep, and strict 503 on listMediaAssets", async () => {
    // 1. Conditional updateMany checks remoteVersion <= dto.version so stale concurrent DTO cannot regress version
    const txCond = {
      mediaAsset: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ id: sampleDto.id, remoteVersion: 1 })
          .mockResolvedValueOnce({
            id: sampleDto.id,
            status: "TRASHED",
            remoteVersion: 3,
            publicUrl: sampleDto.publicUrl,
          }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      articleMediaReference: { upsert: vi.fn() },
      unresolvedMediaReference: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    }
    const result = await upsertProjectedMediaAsset(txCond as never, {
      ...sampleDto,
      status: "ACTIVE",
      version: 2,
    })
    expect(txCond.mediaAsset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: sampleDto.id, remoteVersion: { lte: 2 } },
      })
    )
    expect(result?.remoteVersion).toBe(3)
    expect(result?.status).toBe("TRASHED")

    // 2. Monotonic sync cursor never regresses when another instance already persisted a higher lastSeq
    process.env.MEDIA_BACKEND = "remote"
    process.env.MEDIA_SERVICE_URL = "https://media.moeblue.top"
    process.env.MEDIA_SERVICE_TOKEN = "im_test_token"
    vi.mocked(prisma.mediaSyncState.findUnique).mockResolvedValue({
      id: "default",
      lastSeq: 5,
      lastSyncedAt: null,
      updatedAt: new Date(),
    })
    const txCursor = {
      mediaAsset: {
        findUnique: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
      },
      mediaSyncState: {
        findUnique: vi.fn().mockResolvedValue({ id: "default", lastSeq: 12 }),
        upsert: vi.fn(),
      },
      articleMediaReference: { upsert: vi.fn() },
      unresolvedMediaReference: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    }
    vi.mocked(prisma.$transaction).mockImplementation(async (cb) =>
      cb(txCursor as never)
    )
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ events: [], nextSeq: 7, hasMore: false }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    )
    const syncRes = await syncRemoteMediaChanges({ force: true })
    expect(syncRes.lastSeq).toBe(12)
    expect(txCursor.mediaSyncState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ lastSeq: 12 }),
      })
    )

    // 2b. Lock timeout (55P03) on non-empty sync chunk preserves uncommitted cursor and allows immediate retry
    resetRemoteSyncThrottleForTests()
    vi.mocked(prisma.mediaSyncState.findUnique).mockResolvedValue({
      id: "default",
      lastSeq: 12,
      lastSyncedAt: null,
      updatedAt: new Date(),
    })
    vi.mocked(prisma.$transaction).mockRejectedValueOnce({
      code: "P2010",
      meta: { driverAdapterError: { cause: { originalCode: "55P03" } } },
    })
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            {
              seq: 13,
              eventType: "RENAMED",
              assetId: sampleDto.id,
              assetVersion: 2,
              payload: { ...sampleDto, version: 2 },
              createdAt: "2026-12-25T00:05:00.000Z",
            },
          ],
          nextSeq: 13,
          hasMore: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    )
    const timedOutRes = await syncRemoteMediaChanges({ lockTimeoutMs: 150 })
    expect(timedOutRes.lastSeq).toBe(12)
    expect(timedOutRes.hasMore).toBe(true)
    expect(timedOutRes.syncedEvents).toBe(0)

    // 3. Reconcile sweep converts pending UnresolvedMediaReference into ArticleMediaReference
    const txSweep = {
      unresolvedMediaReference: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "u-late",
            articleId: "art-late",
            publicUrl: sampleDto.publicUrl,
            contentReferenceCount: 1,
            coverReference: false,
          },
        ]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mediaAsset: {
        findMany: vi.fn().mockResolvedValue([
          { id: sampleDto.id, publicUrl: sampleDto.publicUrl },
        ]),
      },
      articleMediaReference: { upsert: vi.fn() },
    }
    const resolved = await reconcilePendingUnresolvedReferences(txSweep as never)
    expect(resolved).toBe(1)
    expect(txSweep.articleMediaReference.upsert).toHaveBeenCalledTimes(1)

    // 4. listMediaAssets throws 503 MEDIA_SERVICE_UNAVAILABLE strictly in remote mode when unreachable
    resetRemoteSyncThrottleForTests()
    delete process.env.MEDIA_SERVICE_URL
    await expect(listMediaAssets()).rejects.toThrow("MEDIA_SERVICE_UNAVAILABLE")

    // With explicit allowStaleCache (used only for SSR shell), returns cached list + syncWarning
    vi.mocked(prisma.mediaAsset.findMany).mockResolvedValueOnce([] as never)
    vi.mocked(prisma.mediaAsset.count).mockResolvedValueOnce(0)
    const staleList = await listMediaAssets({ allowStaleCache: true })
    expect(staleList.syncWarning).toBe("MEDIA_SERVICE_UNAVAILABLE")

    // 5. Same-version TRASHED projection does NOT overwrite local DELETING / DELETE_FAILED lock
    const txDeleting = {
      mediaAsset: {
        findUnique: vi.fn().mockResolvedValueOnce({
          id: sampleDto.id,
          status: "DELETING",
          remoteVersion: 2,
          publicUrl: sampleDto.publicUrl,
        }),
        updateMany: vi.fn(),
        update: vi.fn(),
      },
      articleMediaReference: { upsert: vi.fn() },
      unresolvedMediaReference: { findMany: vi.fn(), deleteMany: vi.fn() },
    }
    const preserved = await upsertProjectedMediaAsset(txDeleting as never, {
      ...sampleDto,
      status: "TRASHED",
      version: 2,
    })
    expect(preserved?.status).toBe("DELETING")
    expect(txDeleting.mediaAsset.updateMany).not.toHaveBeenCalled()
    expect(txDeleting.mediaAsset.update).not.toHaveBeenCalled()
  })
})
