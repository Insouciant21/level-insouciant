import { afterEach, expect, it, vi } from "vitest"
import { getHitokotoQuotes } from "./hitokoto"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it("serves immediate fallback and stale quotes while one refresh runs", async () => {
  vi.useFakeTimers()
  let sequence = 0
  const fetchQuote = vi.fn(async () =>
    Response.json({ hitokoto: "quote " + ++sequence })
  )
  vi.stubGlobal("fetch", fetchQuote)
  const cold = vi.fn()
  void getHitokotoQuotes().then(cold)
  void getHitokotoQuotes()
  await vi.advanceTimersByTimeAsync(0)
  expect(cold).toHaveBeenCalledWith(
    expect.arrayContaining([expect.any(String)])
  )
  expect(fetchQuote).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1200)
  const fresh = ["quote 1", "quote 2", "quote 3"]
  expect(await getHitokotoQuotes()).toEqual(fresh)
  fetchQuote.mockRejectedValue(new Error("offline"))
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(await getHitokotoQuotes()).toEqual(fresh)
  expect(await getHitokotoQuotes()).toEqual(fresh)
  await vi.advanceTimersByTimeAsync(1200)
  expect(await getHitokotoQuotes()).toEqual(fresh)
  expect(fetchQuote).toHaveBeenCalledTimes(6)
})
