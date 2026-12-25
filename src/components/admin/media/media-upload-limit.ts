const MB = 1024 * 1024

// Include the head of the queue so large uploads can drain smaller ones first.
export function canStartUpload(activeSizes: number[], nextSize: number) {
  const largest = Math.max(nextSize, ...activeSizes)
  const limit = largest >= 15 * MB ? 1 : largest >= 5 * MB ? 2 : 3
  return activeSizes.length < limit
}
