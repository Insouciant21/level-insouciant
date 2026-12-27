import { ArticleEngagementPanel } from "./article-engagement-panel"
import { IslandProvider } from "@/components/providers/island-provider"
import { QueryProvider } from "@/components/providers/query-provider"
export default function ArticleEngagementIsland({
  slug,
  location,
}: {
  slug: string
  location: string
}) {
  return (
    <IslandProvider location={location}>
      <QueryProvider>
        <ArticleEngagementPanel slug={slug} />
      </QueryProvider>
    </IslandProvider>
  )
}
