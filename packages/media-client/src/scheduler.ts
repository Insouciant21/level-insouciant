const MB = 1024 * 1024

// Include the head of the queue so large uploads can drain smaller ones first.
export function canStartUpload(activeSizes: number[], nextSize: number): boolean {
  const largest = Math.max(nextSize, ...activeSizes)
  const limit = largest >= 15 * MB ? 1 : largest >= 5 * MB ? 2 : 3
  return activeSizes.length < limit
}

type QueuedTask<T> = {
  sizeBytes: number
  run: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

export function createUploadScheduler() {
  const activeSizes = new Map<symbol, number>()
  const pending: Array<QueuedTask<unknown>> = []

  function pump() {
    while (
      pending.length > 0 &&
      canStartUpload([...activeSizes.values()], pending[0].sizeBytes)
    ) {
      const next = pending.shift()!
      const token = Symbol("upload")
      activeSizes.set(token, next.sizeBytes)

      void Promise.resolve()
        .then(() => next.run())
        .then(next.resolve, next.reject)
        .finally(() => {
          activeSizes.delete(token)
          pump()
        })
    }
  }

  return {
    schedule<T>(sizeBytes: number, run: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        pending.push({
          sizeBytes,
          run: run as () => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
        })
        pump()
      })
    },
    get activeCount() {
      return activeSizes.size
    },
    get pendingCount() {
      return pending.length
    },
  }
}
