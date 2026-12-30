import type { Prisma } from "@prisma/client"

import type { ArticleSummary } from "@/types/blog"
import { formatArchiveCode } from "@/lib/archive-presentation"
import { prisma } from "@/lib/prisma"
import { seriesInputSchema, type SeriesInput } from "@/lib/validation/series"
import { invalidatePublicPages } from "@/server/public-page-cache"
import { cache } from "@/server/request-context"

export type PublicSeriesSummary = {
  id: string
  slug: string
  title: string
  desc: string
  cover: string | null
  articleCount: number
  latestDate: string
  updatedAt: string
}

export type PublicSeriesArticle = ArticleSummary & {
  seriesOrder: number | null
}

export type PublicSeriesDetail = {
  id: string
  slug: string
  title: string
  desc: string
  cover: string | null
  updatedAt: string
  articles: PublicSeriesArticle[]
}

export type ArticleSeriesNavigation = {
  series: {
    id: string
    slug: string
    title: string
    desc: string
  }
  currentIndex: number
  total: number
  items: Array<{
    slug: string
    title: string
    seriesOrder: number | null
  }>
  previous: { slug: string; title: string; seriesOrder: number | null } | null
  next: { slug: string; title: string; seriesOrder: number | null } | null
}

export type ManagedSeriesOption = {
  id: string
  slug: string
  title: string
}

export type ManagedSeriesSummary = {
  id: string
  slug: string
  title: string
  desc: string
  cover: string | null
  totalCount: number
  publishedCount: number
  articles: Array<{
    slug: string
    title: string
    draft: boolean
    seriesOrder: number | null
  }>
  createdAt: string
  updatedAt: string
}

const seriesArticleSelect = {
  archiveNumber: true,
  slug: true,
  title: true,
  desc: true,
  publishedAt: true,
  updatedAt: true,
  tags: true,
  category: true,
  cover: true,
  draft: true,
  seriesOrder: true,
} satisfies Prisma.ArticleSelect

type SeriesArticleRecord = Prisma.ArticleGetPayload<{
  select: typeof seriesArticleSelect
}>

function toPublicSeriesArticle(
  record: SeriesArticleRecord
): PublicSeriesArticle {
  return {
    archiveCode: formatArchiveCode(record.archiveNumber),
    title: record.title,
    desc: record.desc,
    date: record.publishedAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    tags: record.tags,
    category: record.category,
    cover: record.cover,
    draft: record.draft,
    slug: record.slug,
    seriesOrder: record.seriesOrder,
  }
}

export function sortSeriesArticles<
  T extends {
    seriesOrder: number | null
    publishedAt: Date
    archiveNumber: bigint
  },
>(articles: T[]): T[] {
  return [...articles].sort((a, b) => {
    const aHasOrder = a.seriesOrder !== null
    const bHasOrder = b.seriesOrder !== null
    if (aHasOrder && bHasOrder && a.seriesOrder !== b.seriesOrder) {
      return (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0)
    }
    if (aHasOrder !== bHasOrder) {
      return aHasOrder ? -1 : 1
    }
    const timeDiff = a.publishedAt.getTime() - b.publishedAt.getTime()
    if (timeDiff !== 0) return timeDiff
    if (a.archiveNumber < b.archiveNumber) return -1
    if (a.archiveNumber > b.archiveNumber) return 1
    return 0
  })
}

export const getAllPublicSeries = cache(async function getAllPublicSeries(): Promise<
  PublicSeriesSummary[]
> {
  const records = await prisma.series.findMany({
    where: {
      articles: {
        some: { draft: false },
      },
    },
    include: {
      articles: {
        where: { draft: false },
        select: {
          publishedAt: true,
          updatedAt: true,
        },
        orderBy: [{ publishedAt: "desc" }],
      },
    },
  })

  return records
    .map((series) => {
      const latestPublished = series.articles[0]?.publishedAt ?? series.updatedAt
      const latestUpdatedMs = Math.max(
        series.updatedAt.getTime(),
        ...series.articles.map((a) => a.updatedAt.getTime())
      )
      return {
        id: series.id,
        slug: series.slug,
        title: series.title,
        desc: series.desc,
        cover: series.cover,
        articleCount: series.articles.length,
        latestDate: latestPublished.toISOString(),
        updatedAt: new Date(latestUpdatedMs).toISOString(),
      }
    })
    .sort((a, b) => b.latestDate.localeCompare(a.latestDate))
})

export const getPublicSeriesBySlug = cache(
  async function getPublicSeriesBySlug(
    slug: string
  ): Promise<PublicSeriesDetail | null> {
    const series = await prisma.series.findUnique({
      where: { slug },
      include: {
        articles: {
          where: { draft: false },
          select: seriesArticleSelect,
        },
      },
    })

    if (!series || series.articles.length === 0) {
      return null
    }

    const ordered = sortSeriesArticles(series.articles)
    const latestUpdatedMs = Math.max(
      series.updatedAt.getTime(),
      ...ordered.map((a) => a.updatedAt.getTime())
    )

    return {
      id: series.id,
      slug: series.slug,
      title: series.title,
      desc: series.desc,
      cover: series.cover,
      updatedAt: new Date(latestUpdatedMs).toISOString(),
      articles: ordered.map(toPublicSeriesArticle),
    }
  }
)

export async function getArticleSeriesNavigation(
  articleSlug: string
): Promise<ArticleSeriesNavigation | null> {
  const anchor = await prisma.article.findUnique({
    where: { slug: articleSlug },
    select: {
      slug: true,
      draft: true,
      series: {
        select: {
          id: true,
          slug: true,
          title: true,
          desc: true,
          articles: {
            where: { draft: false },
            select: {
              slug: true,
              title: true,
              seriesOrder: true,
              publishedAt: true,
              archiveNumber: true,
            },
          },
        },
      },
    },
  })

  if (!anchor || anchor.draft || !anchor.series) {
    return null
  }

  const ordered = sortSeriesArticles(anchor.series.articles)
  const currentIndex = ordered.findIndex((item) => item.slug === articleSlug)
  if (currentIndex < 0) {
    return null
  }

  const items = ordered.map((item) => ({
    slug: item.slug,
    title: item.title,
    seriesOrder: item.seriesOrder,
  }))

  return {
    series: {
      id: anchor.series.id,
      slug: anchor.series.slug,
      title: anchor.series.title,
      desc: anchor.series.desc,
    },
    currentIndex,
    total: items.length,
    items,
    previous: currentIndex > 0 ? items[currentIndex - 1] : null,
    next: currentIndex < items.length - 1 ? items[currentIndex + 1] : null,
  }
}

export const getManagedSeriesOptions = cache(
  async function getManagedSeriesOptions(): Promise<ManagedSeriesOption[]> {
    return prisma.series.findMany({
      select: {
        id: true,
        slug: true,
        title: true,
      },
      orderBy: [{ title: "asc" }],
    })
  }
)

export const getManagedSeriesList = cache(
  async function getManagedSeriesList(): Promise<ManagedSeriesSummary[]> {
    const records = await prisma.series.findMany({
      orderBy: [{ updatedAt: "desc" }],
      include: {
        articles: {
          select: {
            slug: true,
            title: true,
            draft: true,
            seriesOrder: true,
            publishedAt: true,
            archiveNumber: true,
          },
        },
      },
    })

    return records.map((series) => {
      const ordered = sortSeriesArticles(series.articles)
      const publishedCount = ordered.filter((a) => !a.draft).length
      return {
        id: series.id,
        slug: series.slug,
        title: series.title,
        desc: series.desc,
        cover: series.cover,
        totalCount: ordered.length,
        publishedCount,
        articles: ordered.map((a) => ({
          slug: a.slug,
          title: a.title,
          draft: a.draft,
          seriesOrder: a.seriesOrder,
        })),
        createdAt: series.createdAt.toISOString(),
        updatedAt: series.updatedAt.toISOString(),
      }
    })
  }
)

function parseSeriesInput(input: SeriesInput) {
  const result = seriesInputSchema.safeParse(input)
  if (!result.success) {
    throw new Error("INVALID_SERIES_INPUT")
  }
  return result.data
}

export async function createSeries(input: SeriesInput) {
  const data = parseSeriesInput(input)
  const existing = await prisma.series.findUnique({
    where: { slug: data.slug },
    select: { id: true },
  })
  if (existing) {
    throw new Error("SERIES_SLUG_TAKEN")
  }

  const created = await prisma.series.create({
    data: {
      slug: data.slug,
      title: data.title,
      desc: data.desc,
      cover: data.cover,
    },
  })
  invalidatePublicPages()
  return created
}

export async function updateSeries(id: string, input: SeriesInput) {
  const trimmedId = id.trim()
  if (!trimmedId) {
    throw new Error("SERIES_NOT_FOUND")
  }

  const data = parseSeriesInput(input)
  const existing = await prisma.series.findUnique({
    where: { id: trimmedId },
    select: { id: true, slug: true },
  })
  if (!existing) {
    throw new Error("SERIES_NOT_FOUND")
  }

  if (existing.slug !== data.slug) {
    const conflict = await prisma.series.findUnique({
      where: { slug: data.slug },
      select: { id: true },
    })
    if (conflict) {
      throw new Error("SERIES_SLUG_TAKEN")
    }
  }

  const updated = await prisma.series.update({
    where: { id: trimmedId },
    data: {
      slug: data.slug,
      title: data.title,
      desc: data.desc,
      cover: data.cover,
    },
  })
  invalidatePublicPages()
  return updated
}

export async function deleteSeries(id: string) {
  const trimmedId = id.trim()
  if (!trimmedId) {
    throw new Error("SERIES_NOT_FOUND")
  }

  const existing = await prisma.series.findUnique({
    where: { id: trimmedId },
    select: { id: true },
  })
  if (!existing) {
    throw new Error("SERIES_NOT_FOUND")
  }

  await prisma.$transaction([
    prisma.article.updateMany({
      where: { seriesId: trimmedId },
      data: { seriesId: null, seriesOrder: null },
    }),
    prisma.series.delete({
      where: { id: trimmedId },
    }),
  ])
  invalidatePublicPages()
}
