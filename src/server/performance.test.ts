import { afterEach, expect, it, vi } from "vitest"
import {
  cacheOutcome,
  measure,
  observeRequest,
  recordQuery,
} from "./performance"

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it("keeps metrics opt-in and leaves unobserved bodies alone", async () => {
  vi.stubEnv("PERF_LOG", "0")
  const log = vi.spyOn(console, "info").mockImplementation(() => {})
  const response = new Response("body")
  expect(await observeRequest("/", async () => response)).toBe(response)
  expect(log).not.toHaveBeenCalled()
})

it("isolates concurrent stream metrics and does not log response data", async () => {
  vi.stubEnv("PERF_LOG", "1")
  const log = vi.spyOn(console, "info").mockImplementation(() => {})
  await Promise.all(
    [1, 2].map(async (n) => {
      const response = await observeRequest("/articles/[slug]", async () => {
        cacheOutcome(n === 1 ? "miss" : "hit")
        await measure("render", async () => {
          await Promise.resolve()
          recordQuery(n)
        })
        return new Response("private", {
          headers: { "set-cookie": "secret=1" },
        })
      })
      expect(response.headers.get("set-cookie")).toBe("secret=1")
      expect(await response.text()).toBe("private")
    })
  )
  await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2))
  for (const [line] of log.mock.calls) {
    expect(line).not.toMatch(/private|secret/)
    const data = JSON.parse(line)
    expect(data.stages.db).toEqual({
      count: 1,
      ms: data.cache === "miss" ? 1 : 2,
    })
    expect(data.stages.render.count).toBe(1)
    expect(data.completed).toBe(true)
  }
})
