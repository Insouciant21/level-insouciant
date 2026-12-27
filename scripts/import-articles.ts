import fs from "node:fs/promises"
import path from "node:path"

import matter from "gray-matter"
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "@prisma/client"
import { Pool } from "pg"

import { buildSearchDocument } from "@/lib/content-search"
import {
  collectArticleMediaUrlReferencesDetailed,
  syncArticleMediaReferences,
} from "@/lib/media/reference-sync"

const cwd = process.cwd()
const sourceDirectories = [
  path.join(cwd, "content", "article-seeds"),
  path.join(cwd, "content", "articles"),
]

async function resolveArticlesDirectory(): Promise<string> {
  for (const directory of sourceDirectories) {
    try {
      const stat = await fs.stat(directory)
      if (stat.isDirectory()) {
        return directory
      }
    } catch {
      // Try next fallback seed directory.
    }
  }

  throw new Error("No article seed directory found.")
}

type ArticleFrontmatter = {
  title: string
  desc: string
  date: string
  tags: string[]
  category: string
  cover: string
  draft: boolean
  slug: string
}

function assertFrontmatter(
  data: Record<string, unknown>,
  filePath: string
): ArticleFrontmatter {
  const requiredFields = [
    "title",
    "desc",
    "date",
    "tags",
    "category",
    "cover",
    "draft",
    "slug",
  ] as const

  for (const field of requiredFields) {
    if (!(field in data)) {
      throw new Error(`Missing frontmatter field "${field}" in ${filePath}`)
    }
  }

  if (
    !Array.isArray(data.tags) ||
    !data.tags.every((tag): tag is string => typeof tag === "string")
  ) {
    throw new Error(`Invalid "tags" frontmatter in ${filePath}`)
  }

  if (typeof data.category !== "string") {
    throw new Error(`Invalid "category" frontmatter in ${filePath}`)
  }

  if (typeof data.draft !== "boolean") {
    throw new Error(`Invalid "draft" frontmatter in ${filePath}`)
  }

  return {
    title: String(data.title),
    desc: String(data.desc),
    date: String(data.date),
    tags: data.tags,
    category: data.category,
    cover: String(data.cover),
    draft: data.draft,
    slug: String(data.slug),
  }
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required.")
  }

  const articlesDirectory = await resolveArticlesDirectory()
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
  })
  const adapter = new PrismaPg(pool)
  const prisma = new PrismaClient({ adapter })

  try {
    const files = (await fs.readdir(articlesDirectory))
      .filter((file) => file.endsWith(".mdx"))
      .sort()

    for (const fileName of files) {
      const filePath = path.join(articlesDirectory, fileName)
      const source = await fs.readFile(filePath, "utf8")
      const parsed = matter(source)
      const frontmatter = assertFrontmatter(parsed.data, filePath)
      const searchDocument = buildSearchDocument({
        title: frontmatter.title,
        desc: frontmatter.desc,
        category: frontmatter.category,
        tags: frontmatter.tags,
        content: parsed.content,
      })

      const precomputed = collectArticleMediaUrlReferencesDetailed(
        parsed.content,
        frontmatter.cover
      )

      await prisma.$transaction(async (tx) => {
        const saved = await tx.article.upsert({
          where: {
            slug: frontmatter.slug,
          },
          create: {
            slug: frontmatter.slug,
            title: frontmatter.title,
            desc: frontmatter.desc,
            content: parsed.content,
            category: frontmatter.category,
            tags: frontmatter.tags,
            cover: frontmatter.cover,
            searchDocument,
            draft: frontmatter.draft,
            publishedAt: new Date(frontmatter.date),
            legacySourcePath: path.relative(cwd, filePath),
            mediaReferencesIncomplete: precomputed.parseFailed,
          },
          update: {
            title: frontmatter.title,
            desc: frontmatter.desc,
            content: parsed.content,
            category: frontmatter.category,
            tags: frontmatter.tags,
            cover: frontmatter.cover,
            searchDocument,
            draft: frontmatter.draft,
            publishedAt: new Date(frontmatter.date),
            legacySourcePath: path.relative(cwd, filePath),
            mediaReferencesIncomplete: precomputed.parseFailed,
          },
          select: {
            id: true,
            content: true,
            cover: true,
            mediaReferencesIncomplete: true,
          },
        })

        await syncArticleMediaReferences(tx, saved, precomputed)
      })
    }

    console.log(
      `Imported ${files.length} article(s) from ${path.relative(cwd, articlesDirectory)}.`
    )
  } finally {
    await prisma.$disconnect()
    await pool.end()
  }
}

await main()
