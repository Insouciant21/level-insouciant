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

  it("aborts in-flight search on clear and ignores stale results even if fetch resolves", async () => {
    const fetchMock = vi.mocked(fetch)
    let resolveFetch!: (value: Response) => void
    let capturedSignal: AbortSignal | undefined
    fetchMock.mockImplementationOnce((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    })

    render(<SearchConsole />)
    const input = screen.getByRole("textbox") as HTMLInputElement
    fireEvent.change(input, { target: { value: "alpha" } })
    fireEvent.submit(input.form!)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    fireEvent.change(input, { target: { value: "" } })
    expect(window.location.search).toBe("")
    expect(window.history.state).toEqual({ index: 0 })
    expect(capturedSignal?.aborted).toBe(true)

    resolveFetch(
      new Response(JSON.stringify({ results: [article] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(screen.queryByText("Alpha Archive")).toBeNull()
    expect(screen.queryByText(/FOUND \d+ MATCHES/)).toBeNull()
  })

  it("reads the submitted value from FormData so pre-hydration DOM edits are not lost", async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ results: [article] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    )

    render(<SearchConsole initialQuery="old" />)
    const input = screen.getByRole("textbox") as HTMLInputElement
    // Simulate native DOM edit before React's onChange state update (pre-hydration)
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )!.set!
    nativeSetter.call(input, "fresh")
    fireEvent.submit(input.form!)

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/search?q=fresh",
        expect.objectContaining({ cache: "no-store" })
      )
    )
    expect(window.location.search).toBe("?q=fresh")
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
