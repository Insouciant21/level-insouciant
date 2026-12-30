import { Prisma } from "@prisma/client"

import type { Article, ArticleSummary } from "@/types/blog"
import { prisma } from "@/lib/prisma"
import { formatArchiveCode } from "@/lib/archive-presentation"
import { cache } from "@/server/request-context"

const articleSummarySelect = {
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
} satisfies Prisma.ArticleSelect

const articleDetailSelect = {
  ...articleSummarySelect,
  content: true,
} satisfies Prisma.ArticleSelect

type ArticleSummaryRecord = Prisma.ArticleGetPayload<{
  select: typeof articleSummarySelect
}>

type ArticleDetailRecord = Prisma.ArticleGetPayload<{
  select: typeof articleDetailSelect
}>

function toArticleSummary(record: ArticleSummaryRecord): ArticleSummary {
  return {
    archiveCode: formatArchiveCode(record.archiveNumber),
    title: record.title,
    desc: record.desc,
    date: record.publishedAt.toISOString(),
    updatedAt: record.updatedAt?.toISOString() ?? record.publishedAt.toISOString(),
    tags: record.tags,
    category: record.category,
    cover: record.cover,
    draft: record.draft,
    slug: record.slug,
  }
}

function toArticle(record: ArticleDetailRecord): Article {
  return {
    ...toArticleSummary(record),
    content: record.content,
  }
}

const summaryColumns = Prisma.sql`
  "archiveNumber", "slug", "title", "desc", "category", "tags", "cover", "draft", "publishedAt", "updatedAt"
`

const articleOrder = [
  { publishedAt: "desc" },
  { archiveNumber: "desc" },
] satisfies Prisma.ArticleOrderByWithRelationInput[]

async function listArticleRecords(options?: { includeDrafts?: boolean }) {
  const includeDrafts = options?.includeDrafts ?? false

  return prisma.article.findMany({
    where: includeDrafts ? undefined : { draft: false },
    select: articleSummarySelect,
    orderBy: articleOrder,
  })
}

async function getAllArticlesUncached(options?: { includeDrafts?: boolean }) {
  const records = await listArticleRecords(options)
  return records.map(toArticleSummary)
}

/** Summary reads omit article bodies and are reused within one request. */
const getAllArticlesByDraftPreference = cache(async (includeDrafts: boolean) =>
  getAllArticlesUncached(includeDrafts ? { includeDrafts } : undefined)
)

export function getAllArticles(options?: { includeDrafts?: boolean }) {
  return getAllArticlesByDraftPreference(options?.includeDrafts ?? false)
}

export async function getArticleSummaryBySlug(
  slug: string,
  options?: { includeDrafts?: boolean }
) {
  const includeDrafts = options?.includeDrafts ?? false
  const record = await prisma.article.findUnique({
    where: { slug },
    select: articleSummarySelect,
  })

  if (!record || (!includeDrafts && record.draft)) {
    return null
  }

  return toArticleSummary(record)
}

export async function getArticleBySlug(
  slug: string,
  options?: { includeDrafts?: boolean }
) {
  const includeDrafts = options?.includeDrafts ?? false

  const record = await prisma.article.findUnique({
    where: { slug },
    select: articleDetailSelect,
  })

  if (!record) {
    return null
  }

  if (!includeDrafts && record.draft) {
    return null
  }

  return toArticle(record)
}

export async function isArticlePublished(slug: string) {
  const record = await prisma.article.findUnique({
    where: { slug },
    select: { draft: true },
  })

  return Boolean(record && !record.draft)
}

type ArchiveGroup = {
  name: string
  slug: string
  count: number
  latestDate: string
  articles: ArticleSummary[]
}

function groupArchives(
  articles: ArticleSummary[],
  scope: "tags" | "categories" | "both",
  includeArticles = false
) {
  const tags = new Map<string, ArchiveGroup>()
  const categories = new Map<string, ArchiveGroup>()
  const slugs = new Map<string, string>()
  const seenTags = new Set<string>()

  function add(
    groups: Map<string, ArchiveGroup>,
    name: string,
    article: ArticleSummary
  ) {
    let slug = slugs.get(name)
    if (slug === undefined) {
      slug = toArchiveSlug(name)
      slugs.set(name, slug)
    }
    // A post can have multiple labels that normalize to the same route.
    if (groups === tags) {
      if (seenTags.has(slug)) return
      seenTags.add(slug)
    }
    let group = groups.get(slug)
    if (!group) {
      group = { name, slug, count: 0, latestDate: article.date, articles: [] }
      groups.set(slug, group)
    }
    group.count++
    if (includeArticles) group.articles.push(article)
  }

  // getAllArticles returns newest first, so the first match supplies lastmod.
  for (const article of articles) {
    if (scope !== "categories") {
      seenTags.clear()
      for (const tag of article.tags) add(tags, tag, article)
    }
    if (scope !== "tags") add(categories, article.category, article)
  }

  function sorted(groups: Map<string, ArchiveGroup>) {
    return [...groups.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name)
    )
  }
  return { tags: sorted(tags), categories: sorted(categories) }
}

function archiveItem({ name, slug, count }: ArchiveGroup) {
  return { name, slug, count }
}

export async function getAllTags(articles?: ArticleSummary[]) {
  const { tags } = groupArchives(articles ?? (await getAllArticles()), "tags")
  return tags.map(archiveItem)
}

export async function getAllCategories() {
  return groupArchives(await getAllArticles(), "categories").categories.map(
    archiveItem
  )
}

const filterArticlesByArchive = cache(
  async (archiveType: "tag" | "category", normalizedSlug: string) => {
    const articles: ArticleSummary[] = []
    let name: string | undefined
    for (const article of await getAllArticles()) {
      const match =
        archiveType === "tag"
          ? article.tags.find((tag) => toArchiveSlug(tag) === normalizedSlug)
          : toArchiveSlug(article.category) === normalizedSlug
            ? article.category
            : undefined
      if (match !== undefined) {
        name ??= match
        articles.push(article)
      }
    }
    return name ? { name, articles } : null
  }
)

export function getArticlesByTag(slug: string) {
  return filterArticlesByArchive("tag", toArchiveSlug(slug))
}

export function getArticlesByCategory(slug: string) {
  return filterArticlesByArchive("category", toArchiveSlug(slug))
}

export async function getArchiveOverview() {
  const articles = await getAllArticles()
  const { tags, categories } = groupArchives(articles, "both")
  return { articles, tags, categories }
}

export async function getArticlePagination(slug: string) {
  type Neighbor =
    | (ArticleSummaryRecord & { direction: "previous" | "next" })
    | { direction: null }

  // LEFT JOIN preserves a public article with no neighbors. Reverse the list
  // order on the newer side to pick the nearest previous article.
  const rows = await prisma.$queryRaw<Neighbor[]>(Prisma.sql`
    SELECT neighbor.*
    FROM "Article" AS anchor
    LEFT JOIN LATERAL (
      (SELECT 'previous' AS direction, ${summaryColumns}
       FROM "Article"
       WHERE "draft" = false
         AND ("publishedAt", "archiveNumber") > (anchor."publishedAt", anchor."archiveNumber")
       ORDER BY "publishedAt" ASC, "archiveNumber" ASC LIMIT 1)
      UNION ALL
      (SELECT 'next' AS direction, ${summaryColumns}
       FROM "Article"
       WHERE "draft" = false
         AND ("publishedAt", "archiveNumber") < (anchor."publishedAt", anchor."archiveNumber")
       ORDER BY "publishedAt" DESC, "archiveNumber" DESC LIMIT 1)
    ) AS neighbor ON true
    WHERE anchor."slug" = ${slug} AND anchor."draft" = false
  `)

  if (!rows.length) return null

  const pagination: Record<"previous" | "next", ArticleSummary | null> = {
    previous: null,
    next: null,
  }
  for (const row of rows) {
    if (row.direction) pagination[row.direction] = toArticleSummary(row)
  }
  return pagination
}

export async function getRelatedArticles(article: ArticleSummary, limit = 2) {
  if (limit <= 0) return []

  const records = await prisma.article.findMany({
    where: {
      draft: false,
      slug: { not: article.slug },
      OR: [{ category: article.category }, { tags: { hasSome: article.tags } }],
    },
    select: articleSummarySelect,
    orderBy: articleOrder,
    take: limit,
  })
  return records.map(toArticleSummary)
}

export async function getTagAggregates() {
  return groupArchives(await getAllArticles(), "tags", true).tags
}

export async function searchArticles(query: string) {
  const normalizedQuery = query.trim().toLowerCase()

  if (!normalizedQuery) {
    return []
  }

  // A one- or two-character substring has no interior trigram. Keep the
  // direct checks for short searches, including matches inside Chinese words.
  const useTrigrams = Array.from(normalizedQuery).length >= 3
  const fuzzyMatch = useTrigrams
    ? Prisma.sql`"searchDocument" % ${normalizedQuery}
        AND similarity("searchDocument", ${normalizedQuery}) > 0.05`
    : Prisma.sql`similarity("searchDocument", ${normalizedQuery}) > 0.05`

  const search = prisma.$queryRaw<ArticleSummaryRecord[]>(Prisma.sql`
    SELECT
      ${summaryColumns},
      ts_rank_cd(to_tsvector('simple', "searchDocument"), plainto_tsquery('simple', ${normalizedQuery})) AS "rank",
      similarity("searchDocument", ${normalizedQuery}) AS "similarity"
    FROM "Article"
    WHERE "draft" = false
      AND (
        "searchDocument" ILIKE '%' || ${normalizedQuery} || '%'
        OR (${fuzzyMatch})
        OR to_tsvector('simple', "searchDocument") @@ plainto_tsquery('simple', ${normalizedQuery})
      )
    ORDER BY "rank" DESC, "similarity" DESC, "publishedAt" DESC, "archiveNumber" DESC
    LIMIT 50
  `)

  if (!useTrigrams) return (await search).map(toArticleSummary)

  // % uses an inclusive session threshold. Scope it to this transaction and
  // retain the strict similarity check so the candidate filter loses no hits.
  const [, rows] = await prisma.$transaction([
    prisma.$executeRaw(
      Prisma.sql`SET LOCAL pg_trgm.similarity_threshold = 0.05`
    ),
    search,
  ])
  return rows.map(toArticleSummary)
}

export {
  formatDisplayDate,
  getArchiveHref,
  toArchiveSlug,
} from "./content-presentation"
import { toArchiveSlug } from "./content-presentation"
