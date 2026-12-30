import { describe, expect, it } from "vitest"

import { resolveArticleModifiedTime } from "@/lib/seo"
import { sortSeriesArticles } from "@/lib/series"
import { seriesInputSchema } from "@/lib/validation/series"

describe("series ordering, validation, and SEO modifiedTime", () => {
  it("sorts series articles by seriesOrder asc, nulls last, then publishedAt asc", () => {
    const items = [
      {
        slug: "unordered-late",
        seriesOrder: null,
        publishedAt: new Date("2026-05-02T00:00:00Z"),
        archiveNumber: 5n,
      },
      {
        slug: "part-2",
        seriesOrder: 2,
        publishedAt: new Date("2026-05-01T00:00:00Z"),
        archiveNumber: 2n,
      },
      {
        slug: "unordered-early",
        seriesOrder: null,
        publishedAt: new Date("2026-04-01T00:00:00Z"),
        archiveNumber: 1n,
      },
      {
        slug: "part-1",
        seriesOrder: 1,
        publishedAt: new Date("2026-05-03T00:00:00Z"),
        archiveNumber: 3n,
      },
    ]

    expect(sortSeriesArticles(items).map((i) => i.slug)).toEqual([
      "part-1",
      "part-2",
      "unordered-early",
      "unordered-late",
    ])
  })

  it("validates series slug format and normalizes empty cover to null", () => {
    const parsed = seriesInputSchema.parse({
      slug: "true-final-ascent",
      title: "TrueFinalAscent 攻略合集",
      desc: "从入门到通关",
      cover: "   ",
    })
    expect(parsed.cover).toBeNull()
    expect(
      seriesInputSchema.safeParse({
        slug: "bad/slug with spaces",
        title: "Invalid",
      }).success
    ).toBe(false)
  })

  it("resolves SEO modifiedTime from real updatedAt when later than published date", () => {
    expect(
      resolveArticleModifiedTime({
        date: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-06-15T12:00:00.000Z",
      })
    ).toBe("2026-06-15T12:00:00.000Z")

    expect(
      resolveArticleModifiedTime({
        date: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-04-01T00:00:00.000Z",
      })
    ).toBe("2026-05-01T00:00:00.000Z")

    expect(
      resolveArticleModifiedTime({
        date: "2026-05-01T00:00:00.000Z",
      })
    ).toBe("2026-05-01T00:00:00.000Z")
  })
})
