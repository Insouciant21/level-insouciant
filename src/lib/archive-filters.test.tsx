// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/prisma", () => ({ prisma: { article: { findMany: vi.fn() } } }))

import { initArchiveFilters } from "./archive-filters"

function makeArticle(index: number, tags: string[], category: string) {
  return {
    slug: `article-${index}`,
    title: `Title ${index}`,
    desc: `Desc ${index}`,
    date: "2026-12-01T00:00:00.000Z",
    category,
    tags,
    cover: null,
    draft: false,
    archiveCode: `LVL-${String(index).padStart(3, "0")}`,
  }
}

async function renderArchivePage() {
  vi.resetModules()
  vi.doMock("@/server/pages/articles-index", () => ({}))
  const mod = await import("@/views/articles-index")
  return mod.default
}

describe("initArchiveFilters", () => {
  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("matches non-visible tags beyond first 4 and category filters together", async () => {
    const View = await renderArchivePage()
    const articles = [
      makeArticle(1, ["a", "b", "c", "d", "e", "hidden-tag-six"], "Tech"),
      makeArticle(2, ["fifth-tag-only"], "Life"),
      makeArticle(3, ["x"], "Tech"),
    ]
    document.body.innerHTML = renderToStaticMarkup(<View articles={articles} />)
    initArchiveFilters(document)
    // Idempotent: binding twice does not double-handle events
    initArchiveFilters(document)

    const items = Array.from(
      document.querySelectorAll<HTMLElement>("[data-archive-item]")
    )
    const countEl = document.querySelector("[data-archive-count]")!
    expect(items).toHaveLength(3)
    expect(countEl.textContent).toBe("DISPLAYING 3 / 3 RECORDS")

    // "hidden-tag-six" is not among the first 4 visible tags of card 0
    const input = document.querySelector<HTMLInputElement>(
      "[data-archive-query]"
    )!
    input.value = "hidden-tag-six"
    input.dispatchEvent(new Event("input", { bubbles: true }))

    expect(items[0].style.display).not.toBe("none")
    expect(items[1].style.display).toBe("none")
    expect(items[2].style.display).toBe("none")
    expect(countEl.textContent).toBe("DISPLAYING 1 / 3 RECORDS")

    // Category pill narrows within text query: select "Life" while text query stays
    const lifePill = document.querySelector<HTMLButtonElement>(
      '[data-category-filter="Life"]'
    )!
    lifePill.click()
    expect(countEl.textContent).toBe("DISPLAYING 0 / 3 RECORDS")
    expect(
      (document.querySelector("[data-archive-empty]") as HTMLElement).style
        .display
    ).toBe("")
    expect(
      (document.querySelector("[data-archive-list]") as HTMLElement).style
        .display
    ).toBe("none")
    expect(lifePill.getAttribute("aria-pressed")).toBe("true")

    // Reset restores everything
    ;(
      document.querySelector("[data-archive-reset]") as HTMLButtonElement
    ).click()
    expect(input.value).toBe("")
    expect(countEl.textContent).toBe("DISPLAYING 3 / 3 RECORDS")
    expect(items.every((i) => i.style.display === "")).toBe(true)
    expect(lifePill.getAttribute("aria-pressed")).toBe("false")
  })

  it("clear button clears input and leaves category filter intact", async () => {
    const View = await renderArchivePage()
    const articles = [
      makeArticle(1, ["t"], "Tech"),
      makeArticle(2, ["t"], "Life"),
    ]
    document.body.innerHTML = renderToStaticMarkup(<View articles={articles} />)
    initArchiveFilters(document)

    document
      .querySelector<HTMLButtonElement>('[data-category-filter="Life"]')!
      .click()
    const input = document.querySelector<HTMLInputElement>(
      "[data-archive-query]"
    )!
    input.value = "Title"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    expect(document.querySelector("[data-archive-count]")!.textContent).toBe(
      "DISPLAYING 1 / 2 RECORDS"
    )

    document
      .querySelector<HTMLButtonElement>("[data-archive-clear-query]")!
      .click()
    expect(input.value).toBe("")
    expect(document.querySelector("[data-archive-count]")!.textContent).toBe(
      "DISPLAYING 1 / 2 RECORDS"
    )
  })
})
