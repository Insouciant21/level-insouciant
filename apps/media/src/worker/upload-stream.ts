import {
  validateImageSignature,
  type AcceptedImageMime,
} from "@level-insouciant/media-client"

export class UploadStreamError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number) {
    super(code)
    this.name = "UploadStreamError"
    this.code = code
    this.status = status
  }
}

export async function streamValidatedImageToR2(input: {
  body: ReadableStream<Uint8Array> | null
  bucket: R2Bucket
  objectKey: string
  expectedSize: number
  expectedMime: AcceptedImageMime
  cacheControl: string
}): Promise<{ etag: string; sizeBytes: number }> {
  const { body, bucket, objectKey, expectedSize, expectedMime, cacheControl } =
    input

  if (!body || expectedSize <= 0) {
    throw new UploadStreamError("INVALID_MEDIA_FILE", 400)
  }

  const headerLength = Math.min(expectedSize, 64)
  const reader = body.getReader({ mode: "byob" })

  let header: Uint8Array
  try {
    const firstRead = await reader.readAtLeast(
      headerLength,
      new Uint8Array(headerLength)
    )
    if (!firstRead.value || firstRead.value.byteLength < headerLength) {
      await reader.cancel().catch(() => undefined)
      throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
    }
    header = firstRead.value
  } catch (error) {
    if (error instanceof UploadStreamError) throw error
    await reader.cancel().catch(() => undefined)
    throw new UploadStreamError("INVALID_MEDIA_FILE", 400)
  }

  try {
    validateImageSignature(header, expectedMime)
  } catch {
    await reader.cancel().catch(() => undefined)
    throw new UploadStreamError("INVALID_MEDIA_SIGNATURE", 400)
  }

  const putOptions: R2PutOptions = {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    httpMetadata: {
      contentType: expectedMime,
      cacheControl,
    },
  }

  // Tiny images (<= 64 bytes) do not need FixedLengthStream piping.
  if (expectedSize === header.byteLength) {
    const trailing = await reader.read(new Uint8Array(1))
    if (!trailing.done && trailing.value && trailing.value.byteLength > 0) {
      await reader.cancel().catch(() => undefined)
      throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
    }
    reader.releaseLock()

    const object = await bucket.put(objectKey, header, putOptions)
    if (!object) {
      throw new UploadStreamError("MEDIA_UPLOAD_CONFLICT", 409)
    }
    return { etag: object.etag, sizeBytes: object.size }
  }

  reader.releaseLock()

  const fixed = new FixedLengthStream(expectedSize)
  const putPromise = bucket.put(objectKey, fixed.readable, putOptions)

  const forward = async () => {
    const writer = fixed.writable.getWriter()
    try {
      await writer.write(header)
    } finally {
      writer.releaseLock()
    }
    await body.pipeTo(fixed.writable)
  }

  const [putResult, forwardResult] = await Promise.allSettled([
    putPromise,
    forward(),
  ])

  if (forwardResult.status === "rejected") {
    // Ensure R2 doesn't keep partial state; clean up best-effort if put also resolved.
    if (putResult.status === "fulfilled" && putResult.value) {
      await bucket.delete(objectKey).catch(() => undefined)
    }
    const msg =
      forwardResult.reason instanceof Error
        ? forwardResult.reason.message
        : ""
    if (
      msg.includes("length") ||
      msg.includes("expected") ||
      msg.includes("short") ||
      msg.includes("FixedLengthStream")
    ) {
      throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
    }
    throw new UploadStreamError("INVALID_MEDIA_FILE", 400)
  }

  if (putResult.status === "rejected") {
    throw putResult.reason
  }

  const object = putResult.value
  if (!object) {
    throw new UploadStreamError("MEDIA_UPLOAD_CONFLICT", 409)
  }

  return { etag: object.etag, sizeBytes: object.size }
}
