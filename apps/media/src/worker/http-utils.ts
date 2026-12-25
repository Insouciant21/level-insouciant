import { MediaAppError } from "./asset-service"

export async function readBoundedBody(
  request: Request,
  maxBytes: number,
  errorCode: string = "MEDIA_FILE_TOO_LARGE",
  status: 400 | 413 = 400
): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get("Content-Length")
  if (contentLengthHeader) {
    const length = Number(contentLengthHeader)
    if (Number.isFinite(length) && length > maxBytes) {
      throw new MediaAppError(errorCode, status)
    }
  }

  const body = request.body
  if (!body) {
    return new Uint8Array(0)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new MediaAppError(errorCode, status)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
