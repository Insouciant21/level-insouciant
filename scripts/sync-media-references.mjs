import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "@prisma/client"
import { Pool } from "pg"

import { syncArticleMediaReferences } from "./media-reference-sync.mjs"

function isRetryableDeadlock(error) {
  if (!error || typeof error !== "object") return false
  const seen = new Set()
  const queue = [error]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || typeof current !== "object" || seen.has(current)) {
      continue
    }
    seen.add(current)
    const code = current.code
    const originalCode = current.originalCode
    const kind = current.kind
    if (
      code === "P2034" ||
      code === "40P01" ||
      code === "40001" ||
      originalCode === "40P01" ||
      originalCode === "40001" ||
      kind === "TransactionWriteConflict"
    ) {
      return true
    }
    if (current.meta && typeof current.meta === "object") {
      queue.push(current.meta)
    }
    if (
      current.driverAdapterError &&
      typeof current.driverAdapterError === "object"
    ) {
      queue.push(current.driverAdapterError)
    }
    if (current.cause && typeof current.cause === "object") {
      queue.push(current.cause)
    }
  }
  return false
}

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
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await syncArticleMediaReferences(prisma, article)
          break
        } catch (error) {
          if (isRetryableDeadlock(error) && attempt < 2) {
            continue
          }
          throw error
        }
      }
    }

    console.log(`Synced media references for ${articles.length} article(s).`)
  } finally {
    await prisma.$disconnect()
    await pool.end()
  }
}

await main()
