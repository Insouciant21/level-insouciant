import type { APIContext } from "astro"

import { searchArticles } from "@/lib/content"
import { readSearchQuery } from "@/lib/search-query"

export async function GET({ request }: Pick<APIContext, "request">) {
  const query = readSearchQuery(new URL(request.url).searchParams)

  if (!query) {
    return Response.json({ results: [] })
  }

  try {
    const results = await searchArticles(query)
    return Response.json({ results })
  } catch {
    return Response.json({ error: "SEARCH_FAILED" }, { status: 500 })
  }
}
