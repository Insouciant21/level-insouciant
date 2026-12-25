import { AsyncLocalStorage } from "node:async_hooks"

type Stage = "mdx" | "db" | "render"
type Sample = {
  cache: string
  stages: Partial<Record<Stage, { count: number; ms: number }>>
}

const samples = new AsyncLocalStorage<Sample>()

export function cacheOutcome(value: string) {
  const sample = samples.getStore()
  if (sample) sample.cache = value
}

function record(sample: Sample, name: Stage, ms: number) {
  const stage = (sample.stages[name] ??= { count: 0, ms: 0 })
  stage.count++
  stage.ms += ms
}

export function recordQuery(ms: number) {
  const sample = samples.getStore()
  if (sample) record(sample, "db", ms)
}

export async function measure<T>(
  name: Stage,
  work: () => Promise<T>
): Promise<T> {
  const sample = samples.getStore()
  if (!sample) return work()
  const start = performance.now()
  try {
    return await work()
  } finally {
    record(sample, name, performance.now() - start)
  }
}

// Route templates only. Never log URLs, query text, parameters or credentials.
export function observeRequest(route: string, work: () => Promise<Response>) {
  if (process.env.PERF_LOG !== "1") return work()
  const sample: Sample = { cache: "disabled", stages: {} }
  return samples.run(sample, async () => {
    const start = performance.now()
    function finish(status: number, completed: boolean) {
      const { rss, heapUsed, external } = process.memoryUsage()
      console.info(
        JSON.stringify({
          event: "request_performance",
          route,
          status,
          completed,
          ms: performance.now() - start,
          ...sample,
          rss,
          heapUsed,
          external,
        })
      )
    }
    try {
      const response = await work()
      if (!response.body) {
        finish(response.status, true)
        return response
      }
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      void response.body.pipeTo(stream.writable).then(
        () => finish(response.status, true),
        () => finish(response.status, false)
      )
      return new Response(stream.readable, response)
    } catch (error) {
      finish(500, false)
      throw error
    }
  })
}
