import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import Link from "./navigation"

describe("shared Link", () => {
  it("opts admin links out of client routing and prefetching", () => {
    const html = renderToStaticMarkup(<Link href="/admin/dashboard">后台</Link>)
    expect(html).toContain('data-astro-reload=""')
    expect(html).toContain('data-astro-prefetch="false"')

    const rootAdmin = renderToStaticMarkup(<Link href="/admin">后台</Link>)
    expect(rootAdmin).toContain('data-astro-reload=""')
    expect(rootAdmin).toContain('data-astro-prefetch="false"')
  })

  it("keeps public links prefetched and leaves caller attributes intact", () => {
    const html = renderToStaticMarkup(
      <Link href="/articles" data-testid="articles">
        文章
      </Link>
    )
    expect(html).not.toContain("data-astro-reload")
    expect(html).not.toContain("data-astro-prefetch")
    expect(html).toContain('data-testid="articles"')
    expect(html).toContain('href="/articles"')
  })

  it("does not misclassify lookalike admin-prefixed paths", () => {
    const html = renderToStaticMarkup(<Link href="/administrator">x</Link>)
    expect(html).not.toContain("data-astro-reload")
  })
})
