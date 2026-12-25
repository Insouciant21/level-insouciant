import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "@prisma/client"
import { Pool } from "pg"

import { syncArticleMediaReferences } from "./media-reference-sync.mjs"

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required.")
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
  })
  const adapter = new PrismaPg(pool)
  const prisma = new PrismaClient({ adapter })

  try {
    const articles = await prisma.article.findMany({
      orderBy: { id: "asc" },
      select: {
        id: true,
        content: true,
        cover: true,
        mediaReferencesIncomplete: true,
      },
    })

    for (const article of articles) {
      await syncArticleMediaReferences(prisma, article)
    }

    console.log(`Synced media references for ${articles.length} article(s).`)
  } finally {
    await prisma.$disconnect()
    await pool.end()
  }
}

await main()
