// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SearchConsole } from "./search-console"
import type { ArticleSummary } from "@/types/blog"

const article: ArticleSummary = {
  slug: "level-alpha",
  title: "Alpha Archive",
  desc: "first archive",
  date: "2026-12-01T00:00:00.000Z",
  category: "Notes",
  tags: ["alpha"],
  cover: null,
  draft: false,
  archiveCode: "LVL-001",
}

describe("SearchConsole", () => {
  beforeEach(() => {
    window.history.replaceState({ index: 0 }, "", "/search")
    vi.stubGlobal("fetch", vi.fn())
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("renders a GET form with name=q and SSR initial results without re-fetching", () => {
    const fetchMock = vi.mocked(fetch)
    render(
      <SearchConsole initialQuery="alpha" initialResults={[article]} />
    )

    const input = screen.getByRole("textbox") as HTMLInputElement
    expect(input.name).toBe("q")
    expect(input.form?.getAttribute("method")).toBe("get")
    expect(input.form?.getAttribute("action")).toBe("/search")
    expect(screen.getByText("Alpha Archive")).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("runs a client search on submit and preserves history.state in replaceState", async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ results: [article] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )

    render(<SearchConsole />)
    const input = screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(input, { target: { value: "  alpha  " } })
    fireEvent.submit(input.form!)

    await waitFor(() =>
      expect(screen.getByText("Alpha Archive")).toBeTruthy()
    )
    expect(window.location.search).toBe("?q=alpha")
    expect(window.history.state).toEqual({ index: 0 })
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/search?q=alpha",
      expect.objectContaining({ cache: "no-store" })
    )
  })

  it("cancels in-flight search and ignores stale results when cleared", async () => {
    const fetchMock = vi.mocked(fetch)
    let resolveFetch!: (value: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )

    render(<SearchConsole />)
    const input = screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(input, { target: { value: "alpha" } })
    fireEvent.submit(input.form!)

    fireEvent.change(input, { target: { value: "" } })
    expect(window.location.search).toBe("")
    expect(window.history.state).toEqual({ index: 0 })

    resolveFetch(
      new Response(JSON.stringify({ results: [article] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )
    await Promise.resolve()

    expect(screen.queryByText("Alpha Archive")).toBeNull()
  })

  it("shows initialError on SSR failure without fetching on mount", () => {
    const fetchMock = vi.mocked(fetch)
    render(
      <SearchConsole
        initialQuery="alpha"
        initialResults={null}
        initialError="SEARCH_FAILED"
      />
    )
    expect(screen.getByText(/CONSOLE ERROR: SEARCH_FAILED/)).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
