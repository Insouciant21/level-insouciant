import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { prisma } from "@/lib/prisma"
import { publicPageCache } from "@/server/public-page-cache"
import {
  createMediaAsset,
  deleteMediaAsset,
  getMediaAssetDetails,
  listMediaAssets,
  renameMediaAsset,
  restoreMediaAsset,
  retryMediaAssetDeletion,
} from "@/lib/media/assets"
import {
  finalizeRemotePurgedAsset,
  isRetryableTransactionConflict,
} from "@/lib/media/purge-cleanup"
import { resetRemoteSyncThrottleForTests } from "@/lib/media/remote-sync"

vi.mock("@/lib/prisma", () => ({
  prisma: {
    mediaSyncState: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    mediaAsset: {
      count: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    article: {
      findMany: vi.fn(),
      update: vi.fn(),
    },
    articleMediaReference: {
      count: vi.fn(),
    },
    unresolvedMediaReference: {
      count: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}))

const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch

const asset = {
  id: "asset-1",
  displayName: "screen.png",
  provider: "R2",
  objectKey: "images/2026/08/object.png",
  publicUrl: "https://cdn.example.com/images/object.png",
  originalFilename: "screen.png",
  mimeType: "image/png",
  sizeBytes: 5,
  status: "ACTIVE",
  uploadedByUserId: "admin-1",
  createdAt: new Date("2026-08-04T00:00:00.000Z"),
  updatedAt: new Date("2026-08-04T00:00:00.000Z"),
}

const article = {
  id: "article-1",
  slug: "first-article",
  title: "First article",
  desc: "Description",
  category: "Notes",
  tags: ["tag"],
  content: `Intro\n\n![Screen](${asset.publicUrl})\n`,
  cover: asset.publicUrl,
  draft: false,
  publishedAt: new Date("2026-08-03T00:00:00.000Z"),
}

const tx = {
  mediaSyncState: {
    upsert: vi.fn(),
  },
  mediaAsset: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  articleMediaReference: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn(),
  },
  unresolvedMediaReference: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    createMany: vi.fn(),
    count: vi.fn(),
  },
  article: {
    update: vi.fn(),
    findMany: vi.fn(),
  },
  articleRevision: {
    create: vi.fn(),
  },
}

function resetMocks() {
  vi.resetAllMocks()
  resetRemoteSyncThrottleForTests()
  publicPageCache.clear()
  process.env = {
    ...originalEnv,
    MEDIA_SERVICE_URL: "https://media.moeblue.top",
    MEDIA_SERVICE_TOKEN: "im_blog_token",
  }
  vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
    callback(tx as never)
  )
  vi.mocked(prisma.mediaSyncState.findUnique).mockResolvedValue(null)
  tx.mediaSyncState.upsert.mockResolvedValue({})
  tx.mediaAsset.findUnique.mockResolvedValue(null)
  tx.mediaAsset.create.mockResolvedValue({ ...asset, remoteVersion: 1 })
  tx.mediaAsset.update.mockResolvedValue({ ...asset, status: "DELETING" })
  tx.mediaAsset.updateMany.mockResolvedValue({ count: 1 })
  tx.mediaAsset.findMany.mockResolvedValue([])
  tx.articleMediaReference.findMany.mockResolvedValue([])
  tx.articleMediaReference.deleteMany.mockResolvedValue({ count: 0 })
  tx.articleMediaReference.createMany.mockResolvedValue({ count: 0 })
  tx.articleMediaReference.count.mockResolvedValue(0)
  tx.unresolvedMediaReference.findMany.mockResolvedValue([])
  tx.unresolvedMediaReference.createMany.mockResolvedValue({ count: 0 })
  tx.unresolvedMediaReference.count.mockResolvedValue(0)
  tx.article.findMany.mockResolvedValue([])
  tx.article.update.mockResolvedValue({ ...article, content: "Intro\n" })
  tx.articleRevision.create.mockResolvedValue({})
  vi.mocked(prisma.articleMediaReference.count).mockResolvedValue(0)
  vi.mocked(prisma.unresolvedMediaReference.count).mockResolvedValue(0)
  vi.mocked(prisma.mediaAsset.updateMany).mockResolvedValue({ count: 1 })
}

beforeEach(resetMocks)
afterEach(() => {
  process.env = { ...originalEnv }
  globalThis.fetch = originalFetch
})

describe("media asset service", () => {
  it("uploads to the remote media service and projects the created asset", async () => {
    const remoteDto = {
      id: asset.id,
      displayName: "screen.png",
      objectKey: asset.objectKey,
      publicUrl: asset.publicUrl,
      originalFilename: "screen.png",
      mimeType: "image/png",
      sizeBytes: 5,
      etag: "etag-1",
      status: "ACTIVE",
      version: 1,
      createdBy: "tok-1",
      createdAt: asset.createdAt.toISOString(),
      updatedAt: asset.updatedAt.toISOString(),
      trashedAt: null,
      deletedAt: null,
    }
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              uploadId: "up-1",
              assetId: asset.id,
              objectKey: asset.objectKey,
              uploadUrl: "https://media.moeblue.top/api/v1/uploads/up-1/content",
              uploadToken: "ut-1",
              expiresAt: "2026-12-27T00:10:00.000Z",
              maxBytes: 52428800,
              expectedSize: 5,
              mimeType: "image/png",
              status: "PENDING",
              asset: null,
            },
          }),
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: remoteDto }), { status: 201 })
      )

    const file = new File([Buffer.from("image")], "screen.png", {
      type: "image/png",
    })
    const result = await createMediaAsset({ file, uploadedByUserId: "admin-1" })

    expect(globalThis.fetch).toHaveBeenCalledTimes(2)
    expect(tx.mediaAsset.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          id: asset.id,
          displayName: "screen.png",
          publicUrl: asset.publicUrl,
          uploadedByUserId: "admin-1",
        }),
      })
    )
    expect(result.id).toBe(asset.id)
  })

  it("renames and restores assets via the remote media service without scanning articles", async () => {
    const renamedDto = {
      id: asset.id,
      displayName: "Renamed screen",
      objectKey: asset.objectKey,
      publicUrl: asset.publicUrl,
      originalFilename: asset.originalFilename,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      etag: "etag-1",
      status: "ACTIVE",
      version: 2,
      createdBy: "tok-1",
      createdAt: asset.createdAt.toISOString(),
      updatedAt: asset.updatedAt.toISOString(),
      trashedAt: null,
      deletedAt: null,
    }
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: renamedDto }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { ...renamedDto, version: 3 } }), {
          status: 200,
        })
      )
    tx.mediaAsset.findUnique
      .mockResolvedValueOnce({
        ...asset,
        remoteVersion: 1,
      })
      .mockResolvedValueOnce({
        ...asset,
        displayName: "Renamed screen",
        remoteVersion: 2,
      })
      .mockResolvedValueOnce({
        ...asset,
        displayName: "Renamed screen",
        remoteVersion: 2,
      })
      .mockResolvedValueOnce({
        ...asset,
        displayName: "Renamed screen",
        remoteVersion: 3,
      })
    tx.articleMediaReference.count.mockResolvedValue(2)

    const result = await renameMediaAsset("asset-1", "  Renamed screen  ")

    expect(prisma.article.findMany).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      displayName: "Renamed screen",
      objectKey: asset.objectKey,
      publicUrl: asset.publicUrl,
      linkedArticleCount: 2,
    })

    const restored = await restoreMediaAsset("asset-1")
    expect(restored.id).toBe(asset.id)
  })

  it("lists assets with DB-level linked, unlinked, and paginated queries", async () => {
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            events: [],
            nextSeq: 0,
            hasMore: false,
          }),
          { status: 200 }
        )
      )
    )
    vi.mocked(prisma.mediaAsset.findMany).mockResolvedValueOnce([
      {
        ...asset,
        _count: { articleReferences: 1 },
      },
    ] as never)
    vi.mocked(prisma.mediaAsset.count).mockResolvedValueOnce(1)

    await expect(listMediaAssets({ status: "linked" })).resolves.toMatchObject({
      total: 1,
      items: [{ id: asset.id, linkedArticleCount: 1 }],
    })
    expect(prisma.mediaAsset.findMany).toHaveBeenLastCalledWith({
      where: {
        OR: [
          { status: { in: ["ACTIVE", "TRASHED", "DELETE_FAILED"] } },
          { status: "DELETED", articleReferences: { some: {} } },
        ],
        articleReferences: { some: {} },
      },
      orderBy: { createdAt: "desc" },
      skip: 0,
      take: 24,
      include: {
        _count: {
          select: {
            articleReferences: true,
          },
        },
      },
    })

    vi.mocked(prisma.mediaAsset.findMany).mockResolvedValueOnce([
      {
        ...asset,
        id: "asset-2",
        displayName: "unused.png",
        publicUrl: "https://cdn.example.com/unused.png",
        _count: { articleReferences: 0 },
      },
    ] as never)
    vi.mocked(prisma.mediaAsset.count).mockResolvedValueOnce(1)

    await expect(
      listMediaAssets({
        status: "unlinked",
        query: "unused",
        page: 2,
        pageSize: 12,
      })
    ).resolves.toMatchObject({
      total: 1,
      page: 2,
      pageSize: 12,
      items: [{ id: "asset-2", linkedArticleCount: 0 }],
    })
    expect(prisma.mediaAsset.findMany).toHaveBeenLastCalledWith({
      where: {
        OR: [
          { status: { in: ["ACTIVE", "TRASHED", "DELETE_FAILED"] } },
          { status: "DELETED", articleReferences: { some: {} } },
        ],
        displayName: { contains: "unused", mode: "insensitive" },
        articleReferences: { none: {} },
      },
      orderBy: { createdAt: "desc" },
      skip: 12,
      take: 12,
      include: {
        _count: {
          select: {
            articleReferences: true,
          },
        },
      },
    })
    expect(prisma.article.findMany).not.toHaveBeenCalled()
  })

  it("loads asset details from ArticleMediaReference without reading article content", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue({
      ...asset,
      articleReferences: [
        {
          contentReferenceCount: 2,
          coverReference: true,
          article: {
            id: article.id,
            slug: article.slug,
            title: article.title,
            draft: article.draft,
          },
        },
      ],
    } as never)

    const details = await getMediaAssetDetails(asset.id)

    expect(prisma.article.findMany).not.toHaveBeenCalled()
    expect(details).toMatchObject({
      id: asset.id,
      linkedArticleCount: 1,
      articles: [
        {
          id: article.id,
          slug: article.slug,
          title: article.title,
          draft: article.draft,
          contentReferenceCount: 2,
          coverReference: true,
        },
      ],
    })
  })

  it("trashes an asset on default delete without rewriting articles", async () => {
    const trashedDto = {
      id: asset.id,
      displayName: asset.displayName,
      objectKey: asset.objectKey,
      publicUrl: asset.publicUrl,
      originalFilename: asset.originalFilename,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      etag: "etag-1",
      status: "TRASHED",
      version: 2,
      createdBy: "tok-1",
      createdAt: asset.createdAt.toISOString(),
      updatedAt: asset.updatedAt.toISOString(),
      trashedAt: "2026-12-25T10:00:00.000Z",
      deletedAt: null,
    }
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: trashedDto }), { status: 200 })
      )

    await expect(deleteMediaAsset("asset-1", "admin-1")).resolves.toEqual({
      assetId: "asset-1",
      status: "TRASHED",
      affectedArticleCount: 0,
    })
    expect(tx.article.update).not.toHaveBeenCalled()
  })

  it("executes blog-first article cleanup before calling pool /unlink (requiring TRASHED, preserving DELETED tombstone, and supporting retry)", async () => {
    process.env.MEDIA_SERVICE_URL = "https://media.moeblue.top"
    process.env.MEDIA_SERVICE_TOKEN = "im_blog_unlink_token"

    try {
      const trashedRemoteDto = {
        id: asset.id,
        pool: "blog",
        displayName: asset.displayName,
        objectKey: asset.objectKey,
        publicUrl: asset.publicUrl,
        originalFilename: asset.originalFilename,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        etag: "etag-1",
        status: "TRASHED",
        version: 3,
        createdBy: "tok-1",
        createdAt: asset.createdAt.toISOString(),
        updatedAt: asset.updatedAt.toISOString(),
        trashedAt: "2026-12-25T10:00:00.000Z",
        deletedAt: null,
      }

      // 1. Rejects unlinking ACTIVE remote asset
      globalThis.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { ...trashedRemoteDto, status: "ACTIVE" } }),
          { status: 200 }
        )
      )
      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_NOT_TRASHED")

      // 2. Full blog-first unlink on TRASHED asset -> locks DELETING, cleans linked article FIRST,
      //    verifies 0 remaining references, THEN calls Worker /unlink, and marks DELETED tombstone!
      const callOrder: string[] = []
      tx.article.update.mockImplementationOnce(async () => {
        callOrder.push("article-rewrite")
        return { ...article, content: "Intro\n", cover: null }
      })
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 2, status: "ACTIVE" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([
          { ...article, version: "22222222-2222-4222-8222-222222222222" },
        ] as never) // pre-unlink validation
        .mockResolvedValueOnce([
          { ...article, version: "22222222-2222-4222-8222-222222222222" },
        ] as never) // cleanupArticleReferencesBeforeUnlink fetch
      tx.article.findMany.mockResolvedValueOnce([]) // incompleteDrafts check in claim tx
      tx.article.findMany.mockResolvedValueOnce([]) // incompleteDrafts check in final pre-unlink guard

      const fetchMock = vi
        .fn()
        .mockImplementationOnce(async () => {
          callOrder.push("remote-get")
          return new Response(JSON.stringify({ data: trashedRemoteDto }), {
            status: 200,
          })
        })
        .mockImplementationOnce(async () => {
          callOrder.push("remote-unlink")
          return new Response(
            JSON.stringify({
              assetId: asset.id,
              pool: "blog",
              status: "REMOVED",
              version: 4,
            }),
            { status: 200 }
          )
        })
      globalThis.fetch = fetchMock

      const unlinked = await deleteMediaAsset(asset.id, "admin-1", {
        purge: true,
      })
      expect(unlinked).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 1,
      })
      expect(callOrder).toEqual([
        "remote-get",
        "article-rewrite",
        "remote-unlink",
      ])
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        `https://media.moeblue.top/api/v1/assets/${asset.id}/unlink`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ expectedVersion: 3 }),
        })
      )
      expect(prisma.mediaAsset.delete).not.toHaveBeenCalled()
      expect(tx.mediaAsset.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: asset.id,
            status: "DELETING",
            remoteVersion: 3,
            updatedAt: expect.any(Date),
          }),
          data: expect.objectContaining({
            status: "DELETED",
            remoteVersion: 4,
          }),
        })
      )

      // 3. Remote retryMediaAssetDeletion succeeds from expired DELETING and marks DELETED tombstone
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETING",
        remoteVersion: 3,
        updatedAt: new Date(Date.now() - 5 * 60_000),
      } as never)
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([] as never) // pre-retry validation
        .mockResolvedValueOnce([] as never) // cleanupArticleReferencesBeforeUnlink fetch
      tx.article.findMany.mockResolvedValueOnce([]) // claim tx incompleteDrafts
      tx.article.findMany.mockResolvedValueOnce([]) // pre-unlink guard incompleteDrafts

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: { ...trashedRemoteDto, status: "TRASHED", version: 3 },
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              assetId: asset.id,
              pool: "blog",
              status: "REMOVED",
              version: 4,
            }),
            { status: 200 }
          )
        )

      const retried = await retryMediaAssetDeletion(asset.id)
      expect(retried).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 0,
      })

      // 4. Stale TRASHED v3 GET cannot claim an already-restored ACTIVE v4 projection (zero article rewrites!)
      tx.article.update.mockClear()
      tx.mediaAsset.findUnique.mockResolvedValueOnce({
        ...asset,
        status: "ACTIVE",
        remoteVersion: 4,
      })
      globalThis.fetch = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ data: trashedRemoteDto }), {
          status: 200,
        })
      )
      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_NOT_TRASHED")
      expect(tx.article.update).not.toHaveBeenCalled()

      // 5. Retry aborts with MEDIA_ASSET_VERSION_CONFLICT when remote version advanced (never unlinks un-audited v4!)
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETE_FAILED",
        remoteVersion: 3,
      } as never)
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({
          ...asset,
          status: "DELETE_FAILED",
          remoteVersion: 3,
        })
        .mockResolvedValueOnce({
          ...asset,
          status: "TRASHED",
          remoteVersion: 4,
        })
      const retryFetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { ...trashedRemoteDto, version: 4 } }),
          { status: 200 }
        )
      )
      globalThis.fetch = retryFetch
      await expect(retryMediaAssetDeletion(asset.id)).rejects.toThrow(
        "MEDIA_ASSET_VERSION_CONFLICT"
      )
      expect(retryFetch).toHaveBeenCalledTimes(1)

      // 6. Late /unlink transport failure when DELETED tombstone was already synced returns DELETED
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([] as never) // pre-unlink validation
        .mockResolvedValueOnce([] as never) // cleanupArticleReferencesBeforeUnlink fetch
      vi.mocked(prisma.mediaAsset.updateMany).mockResolvedValueOnce({ count: 0 })
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETED",
        remoteVersion: 4,
      } as never)
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ data: trashedRemoteDto }), {
            status: 200,
          })
        )
        .mockRejectedValueOnce(new Error("connection dropped"))

      const lateRes = await deleteMediaAsset(asset.id, "admin-1", {
        purge: true,
      })
      expect(lateRes).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 0,
      })

      // 7. Worker 401 AUTH_REQUIRED & 403 FORBIDDEN on /unlink map to MEDIA_PURGE_FORBIDDEN;
      //    when 0 articles were modified, local status reverts to TRASHED
      for (const [status, errorCode] of [
        [401, "AUTH_REQUIRED"],
        [403, "FORBIDDEN"],
      ] as const) {
        tx.article.update.mockClear()
        tx.mediaAsset.findUnique
          .mockResolvedValueOnce({
            ...asset,
            remoteVersion: 3,
            status: "TRASHED",
          })
          .mockResolvedValueOnce({
            ...asset,
            remoteVersion: 3,
            status: "TRASHED",
          })
        vi.mocked(prisma.article.findMany)
          .mockResolvedValueOnce([] as never)
          .mockResolvedValueOnce([] as never)
        vi.mocked(prisma.mediaAsset.updateMany).mockResolvedValueOnce({
          count: 1,
        })
        globalThis.fetch = vi
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ data: trashedRemoteDto }), {
              status: 200,
            })
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ error: errorCode }), { status })
          )

        await expect(
          deleteMediaAsset(asset.id, "admin-1", { purge: true })
        ).rejects.toThrow("MEDIA_PURGE_FORBIDDEN")
        expect(prisma.mediaAsset.updateMany).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: { status: "TRASHED" },
          })
        )
      }

      // 8. Final zero-reference guard blocks calling /unlink if a local reference remains after cleanup
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([] as never)
      vi.mocked(prisma.articleMediaReference.count).mockResolvedValueOnce(1)
      const guardedFetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ data: trashedRemoteDto }), {
          status: 200,
        })
      )
      globalThis.fetch = guardedFetchSpy
      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_IN_USE")
      expect(guardedFetchSpy).toHaveBeenCalledTimes(1) // Only GET; /unlink NEVER called!

      // 9. Claim transaction re-checks Article.version: if a linked article turned
      //    into unparseable MDX between preflight and claim, abort BEFORE modifying articles or calling /unlink!
      tx.article.update.mockClear()
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([
        {
          ...article,
          version: "77777777-7777-4777-8777-777777777777",
          content: "Normal body",
          cover: asset.publicUrl,
        },
      ] as never)
      tx.articleMediaReference.findMany.mockResolvedValueOnce([
        { articleId: article.id },
      ])
      tx.article.findMany.mockResolvedValueOnce([
        {
          ...article,
          version: "88888888-8888-4888-8888-888888888888",
          content: "<div>\nWork in progress",
          cover: asset.publicUrl,
        },
      ])
      const fetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ data: trashedRemoteDto }), {
          status: 200,
        })
      )
      globalThis.fetch = fetchSpy

      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_REFERENCE_REWRITE_FAILED")
      expect(fetchSpy).toHaveBeenCalledTimes(1) // Only GET; /unlink NEVER called!
      expect(tx.article.update).not.toHaveBeenCalled()

      // 10. Retry on already-DELETED tombstone with pending ArticleMediaReference
      //     (e.g. delayed UNLINKED event) cleans up article and attributes acting admin!
      tx.article.update.mockClear()
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETED",
        remoteVersion: 4,
        uploadedByUserId: "uploader-99",
      } as never)
      vi.mocked(prisma.articleMediaReference.count).mockResolvedValueOnce(1)
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([
        {
          ...article,
          version: "99999999-9999-4999-8999-999999999999",
          content: `Body ![Hero](${asset.publicUrl})`,
          cover: asset.publicUrl,
        },
      ] as never)
      tx.article.update.mockResolvedValueOnce({
        ...article,
        content: "Body",
        cover: null,
        lastEditedByUserId: "admin-actor",
      })
      const retryDeletedRes = await retryMediaAssetDeletion(
        asset.id,
        "admin-actor"
      )
      expect(retryDeletedRes).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 1,
      })
      expect(tx.article.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            lastEditedByUserId: "admin-actor",
          }),
        })
      )
      expect(tx.articleRevision.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            createdByUserId: "admin-actor",
          }),
        })
      )

      // 11. Incomplete draft mentioning the asset URL (including uppercase host +
      //     default :443 port variant) conservatively blocks BOTH initial unlink
      //     and DELETE_FAILED retry before calling Worker /unlink!
      const nonCanonicalRawUrl = "https://CDN.Example.COM:443/images/object.png"
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({
          ...asset,
          publicUrl: nonCanonicalRawUrl,
          remoteVersion: 3,
          status: "TRASHED",
        })
        .mockResolvedValueOnce({
          ...asset,
          publicUrl: nonCanonicalRawUrl,
          remoteVersion: 3,
          status: "TRASHED",
        })
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([] as never)
      tx.article.findMany.mockResolvedValueOnce([
        {
          id: "draft-broken",
          content: `<div>\n![图](${nonCanonicalRawUrl})`,
          cover: null,
        },
      ])
      const brokenDraftFetchSpy = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { ...trashedRemoteDto, publicUrl: nonCanonicalRawUrl },
          }),
          { status: 200 }
        )
      )
      globalThis.fetch = brokenDraftFetchSpy
      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_REFERENCE_REWRITE_FAILED")
      expect(brokenDraftFetchSpy).toHaveBeenCalledTimes(1)

      // Retry from DELETE_FAILED is also blocked before calling /unlink
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        publicUrl: nonCanonicalRawUrl,
        status: "DELETE_FAILED",
        remoteVersion: 3,
      } as never)
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([] as never)
      tx.article.findMany.mockResolvedValueOnce([
        {
          id: "draft-broken",
          content: `<div>\n![图](${nonCanonicalRawUrl})`,
          cover: null,
        },
      ])
      const retryBrokenDraftSpy = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              ...trashedRemoteDto,
              publicUrl: nonCanonicalRawUrl,
              status: "TRASHED",
              version: 3,
            },
          }),
          { status: 200 }
        )
      )
      globalThis.fetch = retryBrokenDraftSpy
      await expect(retryMediaAssetDeletion(asset.id)).rejects.toThrow(
        "MEDIA_ASSET_IN_USE"
      )
      expect(retryBrokenDraftSpy).toHaveBeenCalledTimes(1)

      // 12. Remote already REMOVED on retry finalizes local DELETED tombstone and cleans leftover refs
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETE_FAILED",
        remoteVersion: 3,
      } as never)
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({
          ...asset,
          status: "DELETE_FAILED",
          remoteVersion: 3,
        })
        .mockResolvedValueOnce({
          ...asset,
          status: "DELETED",
          remoteVersion: 4,
        })
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([] as never)
      globalThis.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { ...trashedRemoteDto, status: "REMOVED", version: 4 },
          }),
          { status: 200 }
        )
      )
      await expect(retryMediaAssetDeletion(asset.id)).resolves.toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 0,
      })

      // 13. Prisma 7 adapter-pg P2010 wrapping SQLSTATE 40P01 / TransactionWriteConflict
      //     is recognized as retryable while unrelated P2010 syntax errors are NOT.
      expect(
        isRetryableTransactionConflict({
          code: "P2010",
          meta: {
            driverAdapterError: {
              cause: {
                kind: "TransactionWriteConflict",
                originalCode: "40P01",
              },
            },
          },
        })
      ).toBe(true)
      expect(
        isRetryableTransactionConflict({
          code: "P2010",
          meta: {
            driverAdapterError: {
              cause: {
                kind: "SyntaxError",
                originalCode: "42601",
              },
            },
          },
        })
      ).toBe(false)
    } finally {
      process.env = originalEnv
      globalThis.fetch = originalFetch
    }
  })

  it("rejects stale unlink finalization when DELETING lease ownership was lost", async () => {
    const originalEnv = process.env
    const originalFetch = globalThis.fetch
    process.env = {
      ...originalEnv,
      MEDIA_SERVICE_URL: "https://media.moeblue.top",
      MEDIA_SERVICE_TOKEN: "im_blog_secret",
    }

    try {
      const trashedRemoteDto = {
        id: asset.id,
        displayName: asset.displayName,
        originalFilename: asset.originalFilename,
        objectKey: asset.objectKey,
        publicUrl: asset.publicUrl,
        mimeType: asset.mimeType,
        sizeBytes: asset.sizeBytes,
        sha256: "e".repeat(64),
        width: 800,
        height: 600,
        status: "TRASHED",
        pool: "blog",
        refCount: 1,
        version: 3,
        createdBy: "token-blog",
        createdAt: asset.createdAt.toISOString(),
        updatedAt: asset.updatedAt.toISOString(),
        trashedAt: asset.updatedAt.toISOString(),
        deletedAt: null,
      }

      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([] as never) // pre-unlink validation
        .mockResolvedValueOnce([] as never) // cleanupArticleReferencesBeforeUnlink
      tx.article.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      tx.mediaAsset.updateMany
        .mockResolvedValueOnce({ count: 1 }) // upsertProjectedMediaAsset
        .mockResolvedValueOnce({ count: 1 }) // initial DELETING claim succeeds
        .mockResolvedValueOnce({ count: 0 }) // tombstone write loses ownership (expired or superseded claim)
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "DELETING",
        remoteVersion: 3,
        updatedAt: new Date(Date.now() + 10_000),
      } as never)

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ data: trashedRemoteDto }), {
            status: 200,
          })
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              assetId: asset.id,
              pool: "blog",
              status: "REMOVED",
              version: 4,
            }),
            { status: 200 }
          )
        )

      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_VERSION_CONFLICT")

      expect(tx.mediaAsset.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            id: asset.id,
            status: "DELETING",
            remoteVersion: 3,
            updatedAt: expect.any(Date),
          },
          data: expect.objectContaining({
            status: "DELETED",
            remoteVersion: 4,
          }),
        })
      )
    } finally {
      process.env = originalEnv
      globalThis.fetch = originalFetch
    }
  })

  it("defers DELETED tombstone and persists DELETE_FAILED when finalizeRemotePurgedAsset hits cleanup cap", async () => {
    for (const initialStatus of ["DELETE_FAILED", "DELETED"] as const) {
      resetMocks()
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([
        {
          ...article,
          version: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          content: `Body ![Hero](${asset.publicUrl})`,
          cover: null,
        },
      ] as never)
      tx.article.update.mockResolvedValueOnce({
        ...article,
        content: "Body",
        cover: null,
      })
      vi.mocked(prisma.articleMediaReference.count).mockResolvedValueOnce(1)
      tx.mediaAsset.updateMany.mockResolvedValueOnce({ count: 1 })

      const cappedRes = await finalizeRemotePurgedAsset({
        id: asset.id,
        asset: {
          ...asset,
          status: initialStatus,
          remoteVersion: 4,
        } as never,
        expectedVersion: 4,
        claimTime: null,
        editorUserId: "admin-1",
        maxBatches: 1,
        batchSize: 1,
      })

      expect(cappedRes).toEqual({
        assetId: asset.id,
        status: "DELETE_FAILED",
        affectedArticleCount: 1,
        pendingReferenceCleanup: true,
      })
      expect(tx.mediaAsset.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: asset.id },
          data: { status: "DELETE_FAILED" },
        })
      )
    }
  })
})
