import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  collectArticleMediaUrlReferences,
  normalizeAssetUrl,
  syncArticleMediaReferences,
} from "@/lib/media/reference-sync"

const tx = {
  mediaAsset: {
    findMany: vi.fn(),
  },
  articleMediaReference: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
  },
  unresolvedMediaReference: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
  },
  article: {
    update: vi.fn(),
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  tx.mediaAsset.findMany.mockResolvedValue([])
  tx.articleMediaReference.deleteMany.mockResolvedValue({ count: 0 })
  tx.articleMediaReference.createMany.mockResolvedValue({ count: 0 })
  tx.unresolvedMediaReference.deleteMany.mockResolvedValue({ count: 0 })
  tx.unresolvedMediaReference.createMany.mockResolvedValue({ count: 0 })
  tx.article.update.mockResolvedValue({})
})

describe("article media reference sync", () => {
  it("normalizes trailing slashes without stripping protocol", () => {
    expect(normalizeAssetUrl("https://cdn.example.com/a.png/")).toBe(
      "https://cdn.example.com/a.png"
    )
    expect(normalizeAssetUrl("https://")).toBe("https://")
  })

  it("collects content, JSX <img>, reference-style, and cover references while ignoring broken MDX", () => {
    const refs = collectArticleMediaUrlReferences(
      [
        "![one](https://cdn.example.com/a.png)",
        "![two](https://cdn.example.com/a.png/)",
        `<img src="https://cdn.example.com/a.png?v=1" alt="jsx" />`,
        "![ref][r1]",
        "[r1]: https://cdn.example.com/ref.png",
        "```md",
        "![code](https://cdn.example.com/ignored.png)",
        "```",
      ].join("\n\n"),
      "https://cdn.example.com/a.png"
    )

    expect(refs.get("https://cdn.example.com/a.png")).toEqual({
      contentReferenceCount: 3,
      coverReference: true,
    })
    expect(refs.get("https://cdn.example.com/ref.png")).toEqual({
      contentReferenceCount: 1,
      coverReference: false,
    })
    expect(refs.has("https://cdn.example.com/ignored.png")).toBe(false)

    const fallbackRefs = collectArticleMediaUrlReferences(
      "<Broken ![x](https://cdn.example.com/a.png)",
      "https://cdn.example.com/cover.png/"
    )
    expect(fallbackRefs.get("https://cdn.example.com/cover.png")).toEqual({
      contentReferenceCount: 0,
      coverReference: true,
    })
  })

  it("syncs matched MediaAsset rows and stores unmatched URLs as UnresolvedMediaReference", async () => {
    tx.mediaAsset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        publicUrl: "https://cdn.example.com/a.png",
        status: "ACTIVE",
      },
    ])

    await syncArticleMediaReferences(tx as never, {
      id: "article-1",
      content:
        "![one](https://cdn.example.com/a.png)\n![ext](https://other.example.com/b.png)",
      cover: "https://cdn.example.com/a.png/",
    })

    expect(tx.articleMediaReference.deleteMany).toHaveBeenCalledWith({
      where: { articleId: "article-1" },
    })
    expect(tx.mediaAsset.findMany).toHaveBeenCalledWith({
      where: {
        publicUrl: {
          in: [
            "https://cdn.example.com/a.png",
            "https://cdn.example.com/a.png/",
            "https://other.example.com/b.png",
            "https://other.example.com/b.png/",
          ],
        },
      },
      select: {
        id: true,
        publicUrl: true,
        status: true,
      },
    })
    expect(tx.articleMediaReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          articleId: "article-1",
          mediaAssetId: "asset-1",
          contentReferenceCount: 1,
          coverReference: true,
        },
      ],
    })
    expect(tx.unresolvedMediaReference.createMany).toHaveBeenCalledWith({
      data: [
        {
          articleId: "article-1",
          publicUrl: "https://other.example.com/b.png",
          contentReferenceCount: 1,
          coverReference: false,
        },
      ],
      skipDuplicates: true,
    })
  })

  it("blocks saving references to DELETING, DELETE_FAILED, or DELETED assets", async () => {
    for (const status of ["DELETING", "DELETE_FAILED", "DELETED"] as const) {
      vi.clearAllMocks()
      tx.mediaAsset.findMany.mockResolvedValue([
        {
          id: "asset-del",
          publicUrl: "https://cdn.example.com/del.png",
          status,
        },
      ])

      await expect(
        syncArticleMediaReferences(tx as never, {
          id: "article-1",
          content: "![d](https://cdn.example.com/del.png)",
          cover: null,
        })
      ).rejects.toThrow("MEDIA_ASSET_DELETING")
      expect(tx.articleMediaReference.createMany).not.toHaveBeenCalled()
    }
  })

  it("preserves existing body references, marks mediaReferencesIncomplete, and still records non-self-closing HTML <img> tags", async () => {
    tx.mediaAsset.findMany.mockResolvedValue([
      {
        id: "asset-html",
        publicUrl: "https://cdn.example.com/non-self-closing.png",
        status: "ACTIVE",
      },
    ])

    await syncArticleMediaReferences(tx as never, {
      id: "article-1",
      content:
        'Hello <img src="https://cdn.example.com/non-self-closing.png" alt="html"> and <img src="https://cdn.example.com/new-ext.png">',
      cover: null,
    })

    expect(tx.articleMediaReference.deleteMany).not.toHaveBeenCalled()
    expect(tx.article.update).toHaveBeenCalledWith({
      where: { id: "article-1" },
      data: { mediaReferencesIncomplete: true },
    })
    expect(tx.articleMediaReference.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          articleId_mediaAssetId: {
            articleId: "article-1",
            mediaAssetId: "asset-html",
          },
        },
      })
    )
    expect(tx.unresolvedMediaReference.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          articleId_publicUrl: {
            articleId: "article-1",
            publicUrl: "https://cdn.example.com/new-ext.png",
          },
        },
      })
    )
  })

  it("clears existing references without querying assets when article has no images", async () => {
    await syncArticleMediaReferences(tx as never, {
      id: "article-1",
      content: "Plain text without images",
      cover: null,
    })

    expect(tx.articleMediaReference.deleteMany).toHaveBeenCalledWith({
      where: { articleId: "article-1" },
    })
    expect(tx.mediaAsset.findMany).not.toHaveBeenCalled()
    expect(tx.articleMediaReference.createMany).not.toHaveBeenCalled()
  })

  it("blocks saving articles with MdxBodyImage or srcSet referencing a DELETING asset", async () => {
    const deletingAsset = {
      id: "asset-del",
      publicUrl: "https://img.test/post/aaaaaa.png",
      status: "DELETING",
    }

    tx.mediaAsset.findMany.mockResolvedValue([deletingAsset])

    await expect(
      syncArticleMediaReferences(tx as never, {
        id: "article-1",
        content: '<MdxBodyImage src="https://img.test/post/aaaaaa.png" />',
        cover: null,
      })
    ).rejects.toThrow("MEDIA_ASSET_DELETING")

    await expect(
      syncArticleMediaReferences(tx as never, {
        id: "article-1",
        content:
          '<img src="https://img.test/post/other.png" srcSet="https://img.test/post/aaaaaa.png 2x" />',
        cover: null,
      })
    ).rejects.toThrow("MEDIA_ASSET_DELETING")
  })

  it("allows full reference resync when enforceBlockedStatus is false", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 })
    const createMany = vi.fn().mockResolvedValue({ count: 1 })
    const tx = {
      mediaAsset: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "asset-deleting",
            publicUrl: "https://img.test/post/aaaaaa.png",
            status: "DELETE_FAILED",
          },
        ]),
      },
      articleMediaReference: {
        deleteMany,
        createMany,
      },
    }

    await expect(
      syncArticleMediaReferences(
        tx as never,
        {
          id: "article-1",
          content: "![Keep](https://img.test/post/aaaaaa.png)",
          cover: null,
        },
        undefined,
        { enforceBlockedStatus: false }
      )
    ).resolves.toBeUndefined()

    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          articleId: "article-1",
          mediaAssetId: "asset-deleting",
          contentReferenceCount: 1,
          coverReference: false,
        },
      ],
    })
  })
})
