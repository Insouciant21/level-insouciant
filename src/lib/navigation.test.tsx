import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import Link, { isAdminHref } from "./navigation"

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

  it("recognizes /admin?query and /admin#hash and site absolute admin URLs", () => {
    for (const href of [
      "/admin?tab=users",
      "/admin#section",
      "https://blog.moeblue.top/admin/settings",
      "https://blog.moeblue.top/admin",
    ]) {
      expect(isAdminHref(href)).toBe(true)
      const html = renderToStaticMarkup(<Link href={href}>x</Link>)
      expect(html).toContain('data-astro-reload=""')
      expect(html).toContain('data-astro-prefetch="false"')
    }
    for (const href of [
      "https://evil.example/admin/dashboard",
      "//evil.example/admin",
      "mailto:admin@example.test",
      "/administrator",
      "/articles/admin",
    ]) {
      expect(isAdminHref(href)).toBe(false)
    }
  })
})
