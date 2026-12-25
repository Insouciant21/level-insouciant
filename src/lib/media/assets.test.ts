import { beforeEach, describe, expect, it, vi } from "vitest"

import { prisma } from "@/lib/prisma"
import { publicPageCache } from "@/server/public-page-cache"
import {
  createMediaAsset,
  deleteMediaAsset,
  getMediaAssetDetails,
  listMediaAssets,
  renameMediaAsset,
  retryMediaAssetDeletion,
} from "@/lib/media/assets"
import { isRetryableTransactionConflict } from "@/lib/media/purge-cleanup"
import {
  createObjectKey,
  getActiveMediaProvider,
  getObjectStorageProvider,
} from "@/lib/media/storage"

vi.mock("@/lib/prisma", () => ({
  prisma: {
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

vi.mock("@/lib/media/storage", () => ({
  createObjectKey: vi.fn(),
  getActiveMediaProvider: vi.fn(),
  getObjectStorageProvider: vi.fn(),
}))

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

const storageProvider = {
  upload: vi.fn(),
  delete: vi.fn(),
  publicUrl: vi.fn(),
}

const tx = {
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
  vi.clearAllMocks()
  publicPageCache.clear()
  vi.mocked(createObjectKey).mockReturnValue(asset.objectKey)
  vi.mocked(getActiveMediaProvider).mockReturnValue("r2")
  vi.mocked(getObjectStorageProvider).mockReturnValue(storageProvider)
  storageProvider.publicUrl.mockReturnValue(asset.publicUrl)
  storageProvider.upload.mockResolvedValue(undefined)
  storageProvider.delete.mockResolvedValue(undefined)
  vi.mocked(prisma.$transaction).mockImplementation(async (callback) =>
    callback(tx as never)
  )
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

describe("media asset service", () => {
  it("uploads before creating the database record", async () => {
    vi.mocked(prisma.mediaAsset.create).mockResolvedValue(asset as never)

    const file = new File([Buffer.from("image")], "screen.png", {
      type: "image/png",
    })
    const result = await createMediaAsset({ file, uploadedByUserId: "admin-1" })

    expect(storageProvider.upload).toHaveBeenCalledWith({
      objectKey: asset.objectKey,
      body: Buffer.from("image"),
      contentType: "image/png",
    })
    expect(prisma.mediaAsset.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        displayName: "screen.png",
        provider: "R2",
        objectKey: asset.objectKey,
        publicUrl: asset.publicUrl,
        uploadedByUserId: "admin-1",
      }),
    })
    expect(storageProvider.upload.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prisma.mediaAsset.create).mock.invocationCallOrder[0] ?? 0
    )
    expect(result.id).toBe(asset.id)
  })

  it("cleans up the uploaded object when database creation fails", async () => {
    vi.mocked(prisma.mediaAsset.create).mockRejectedValue(new Error("db down"))

    const file = new File([Buffer.from("image")], "screen.png", {
      type: "image/png",
    })

    await expect(
      createMediaAsset({ file, uploadedByUserId: "admin-1" })
    ).rejects.toThrow("db down")
    expect(storageProvider.delete).toHaveBeenCalledWith(asset.objectKey)
  })

  it("renames only the display name without scanning articles", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.mediaAsset.update).mockResolvedValue({
      ...asset,
      displayName: "Renamed screen",
      _count: { articleReferences: 2 },
    } as never)

    const result = await renameMediaAsset("asset-1", "  Renamed screen  ")

    expect(prisma.mediaAsset.update).toHaveBeenCalledWith({
      where: { id: "asset-1" },
      data: { displayName: "Renamed screen" },
      include: {
        _count: {
          select: {
            articleReferences: true,
          },
        },
      },
    })
    expect(prisma.article.findMany).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      displayName: "Renamed screen",
      objectKey: asset.objectKey,
      publicUrl: asset.publicUrl,
      linkedArticleCount: 2,
    })
  })

  it("lists assets with DB-level linked, unlinked, and paginated queries", async () => {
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
        status: { in: ["ACTIVE", "DELETE_FAILED"] },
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
      listMediaAssets({ status: "unlinked", query: "unused", page: 2, pageSize: 12 })
    ).resolves.toMatchObject({
      total: 1,
      page: 2,
      pageSize: 12,
      items: [{ id: "asset-2", linkedArticleCount: 0 }],
    })
    expect(prisma.mediaAsset.findMany).toHaveBeenLastCalledWith({
      where: {
        status: { in: ["ACTIVE", "DELETE_FAILED"] },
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

  it("removes references and cover before deleting the object", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.article.findMany).mockResolvedValue([article] as never)
    vi.mocked(prisma.mediaAsset.delete).mockResolvedValue(asset as never)

    const result = await deleteMediaAsset("asset-1", "admin-1")

    expect(prisma.article.findMany).toHaveBeenCalledWith({
      where: {
        mediaReferences: {
          some: {
            mediaAssetId: asset.id,
          },
        },
      },
      select: expect.objectContaining({
        id: true,
        content: true,
        cover: true,
      }),
    })
    expect(tx.mediaAsset.update).toHaveBeenCalledWith({
      where: { id: asset.id },
      data: { status: "DELETING" },
    })
    expect(tx.articleMediaReference.deleteMany).toHaveBeenCalledWith({
      where: { mediaAssetId: asset.id },
    })
    expect(tx.article.update).toHaveBeenCalledWith({
      where: { id: article.id },
      data: expect.objectContaining({
        content: "Intro\n",
        cover: null,
        lastEditedByUserId: "admin-1",
      }),
    })
    expect(tx.articleRevision.create).toHaveBeenCalled()
    expect(storageProvider.delete).toHaveBeenCalledWith(asset.objectKey)
    expect(prisma.mediaAsset.delete).toHaveBeenCalledWith({
      where: { id: asset.id },
    })
    expect(result).toMatchObject({
      status: "DELETED",
      affectedArticleCount: 1,
    })
  })

  it("keeps a failed deletion retryable", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.article.findMany).mockResolvedValue([] as never)
    storageProvider.delete.mockRejectedValue(new Error("storage down"))
    vi.mocked(prisma.mediaAsset.update).mockResolvedValue({
      ...asset,
      status: "DELETE_FAILED",
    } as never)

    await expect(deleteMediaAsset("asset-1", "admin-1")).resolves.toMatchObject(
      {
        status: "DELETE_FAILED",
      }
    )
    expect(prisma.mediaAsset.update).toHaveBeenCalledWith({
      where: { id: asset.id },
      data: { status: "DELETE_FAILED" },
    })

    storageProvider.delete.mockResolvedValue(undefined)
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue({
      ...asset,
      status: "DELETE_FAILED",
    } as never)
    vi.mocked(prisma.mediaAsset.delete).mockResolvedValue(asset as never)

    await expect(retryMediaAssetDeletion("asset-1")).resolves.toMatchObject({
      status: "DELETED",
    })
    expect(prisma.mediaAsset.delete).toHaveBeenCalledWith({
      where: { id: asset.id },
    })
  })

  it("refreshes rewritten article HTML before object storage deletion completes", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.article.findMany).mockResolvedValue([article] as never)
    const request = new Request(
      "https://blog.moeblue.top/articles/first-article"
    )
    const render = async () =>
      new Response("rewritten article", {
        headers: { "content-type": "text/html" },
      })
    await (await publicPageCache.respond(request, render)).text()

    let cacheStatus: string | null = null
    storageProvider.delete.mockImplementationOnce(async () => {
      const response = await publicPageCache.respond(request, render)
      cacheStatus = response.headers.get("x-page-cache")
      await response.text()
    })
    await deleteMediaAsset(asset.id, "admin-1")
    expect(cacheStatus).toBe("MISS")
  })

  it("does not mutate the database when an affected article cannot be rewritten", async () => {
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.article.findMany).mockResolvedValue([
      { ...article, content: "<Broken" },
    ] as never)

    await expect(deleteMediaAsset("asset-1", "admin-1")).rejects.toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(storageProvider.delete).not.toHaveBeenCalled()
  })

  it("enforces Article.version optimistic lock when rewriting linked articles on delete", async () => {
    const versionedArticle = {
      ...article,
      version: "11111111-1111-4111-8111-111111111111",
    }
    vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValue(asset as never)
    vi.mocked(prisma.article.findMany).mockResolvedValue([
      versionedArticle,
    ] as never)
    tx.article.update.mockRejectedValueOnce(
      Object.assign(new Error("Record to update not found"), { code: "P2025" })
    )

    await expect(deleteMediaAsset("asset-1", "admin-1")).rejects.toThrow(
      "ARTICLE_VERSION_CONFLICT"
    )
    expect(tx.article.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: versionedArticle.id,
          version: versionedArticle.version,
        },
      })
    )
    expect(storageProvider.delete).not.toHaveBeenCalled()
  })

  it("executes remote protected permanent purge (requiring TRASHED, rewriting articles, preserving DELETED tombstone, and supporting retry)", async () => {
    const originalEnv = { ...process.env }
    const originalFetch = globalThis.fetch
    process.env.MEDIA_BACKEND = "remote"
    process.env.MEDIA_SERVICE_URL = "https://media.moeblue.top"
    process.env.MEDIA_SERVICE_TOKEN = "im_blog_purge_token"

    try {
      const trashedRemoteDto = {
        id: asset.id,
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

      // 1. Rejects purging ACTIVE remote asset
      globalThis.fetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { ...trashedRemoteDto, status: "ACTIVE" } }),
          { status: 200 }
        )
      )
      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_NOT_TRASHED")

      // 2. Full protected purge on TRASHED asset -> locks DELETING, calls Worker /purge FIRST,
      //    then rewrites linked article and marks DELETED tombstone!
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 2, status: "ACTIVE" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([
          { ...article, version: "22222222-2222-4222-8222-222222222222" },
        ] as never) // pre-purge validation
        .mockResolvedValueOnce([
          { ...article, version: "22222222-2222-4222-8222-222222222222" },
        ] as never) // finalizeRemotePurgedAsset out-of-tx fetch
      tx.article.findMany.mockResolvedValueOnce([]) // incompleteArticles check in claim tx

      const fetchMock = vi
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
              status: "DELETED",
              cachePurged: true,
            }),
            { status: 200 }
          )
        )
      globalThis.fetch = fetchMock

      const purged = await deleteMediaAsset(asset.id, "admin-1", {
        purge: true,
      })
      expect(purged).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 1,
        cachePurged: true,
      })
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        `https://media.moeblue.top/api/v1/assets/${asset.id}/purge`,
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
        .mockResolvedValueOnce([] as never) // finalizeRemotePurgedAsset out-of-tx fetch
      tx.article.findMany.mockResolvedValueOnce([]) // incompleteArticles check in claim tx

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              data: { ...trashedRemoteDto, status: "PURGE_FAILED", version: 3 },
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              assetId: asset.id,
              status: "DELETED",
              cachePurged: false,
            }),
            { status: 200 }
          )
        )

      const retried = await retryMediaAssetDeletion(asset.id)
      expect(retried).toEqual({
        assetId: asset.id,
        status: "DELETED",
        affectedArticleCount: 0,
        cachePurged: false,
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

      // 5. Retry aborts with MEDIA_ASSET_VERSION_CONFLICT when remote version advanced (never purges un-audited v4!)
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

      // 6. Late /purge failure when DELETED tombstone was already synced finalizes article cleanup and returns DELETED
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany)
        .mockResolvedValueOnce([] as never) // pre-purge validation
        .mockResolvedValueOnce([] as never) // finalizeRemotePurgedAsset out-of-tx fetch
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

      // 7. Worker 401 AUTH_REQUIRED & 403 FORBIDDEN map to MEDIA_PURGE_FORBIDDEN with ZERO article modifications!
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
        vi.mocked(prisma.article.findMany).mockResolvedValueOnce([
          { ...article, version: "33333333-3333-4333-8333-333333333333" },
        ] as never)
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
        expect(tx.article.update).not.toHaveBeenCalled()
      }

      // 8. Lost claim when synced row is already ACTIVE v4 throws MEDIA_ASSET_VERSION_CONFLICT
      //    AND leaves article completely untouched!
      tx.article.update.mockClear()
      tx.mediaAsset.findUnique
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
        .mockResolvedValueOnce({ ...asset, remoteVersion: 3, status: "TRASHED" })
      vi.mocked(prisma.article.findMany).mockResolvedValueOnce([
        { ...article, version: "66666666-6666-4666-8666-666666666666" },
      ] as never)
      vi.mocked(prisma.mediaAsset.updateMany).mockResolvedValueOnce({ count: 0 })
      vi.mocked(prisma.mediaAsset.findUnique).mockResolvedValueOnce({
        ...asset,
        status: "ACTIVE",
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

      await expect(
        deleteMediaAsset(asset.id, "admin-1", { purge: true })
      ).rejects.toThrow("MEDIA_ASSET_VERSION_CONFLICT")
      expect(tx.article.update).not.toHaveBeenCalled()

      // 9. Claim transaction re-checks Article.version: if a linked article turned
      //    into unparseable MDX between preflight and claim, abort BEFORE calling /purge!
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
      expect(fetchSpy).toHaveBeenCalledTimes(1) // Only GET; /purge NEVER called!

      // 10. Retry on already-DELETED tombstone with pending ArticleMediaReference
      //     (e.g. delayed PURGED event) cleans up article and attributes acting admin!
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
      //     default :443 port variant) conservatively blocks BOTH initial purge
      //     and DELETE_FAILED retry before calling Worker /purge!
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

      // Retry from DELETE_FAILED is also blocked before calling /purge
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
              status: "PURGE_FAILED",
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

      // 12. Prisma 7 adapter-pg P2010 wrapping SQLSTATE 40P01 / TransactionWriteConflict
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
})
