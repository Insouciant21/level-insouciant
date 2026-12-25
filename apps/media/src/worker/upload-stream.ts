import {
  validateImageSignature,
  type AcceptedImageMime,
} from "@level-insouciant/media-client"

export class UploadStreamError extends Error {
  readonly code: string
  readonly status: 400 | 409 | 500
  readonly ambiguousR2State: boolean

  constructor(
    code: string,
    status: 400 | 409 | 500,
    options?: { ambiguousR2State?: boolean }
  ) {
    super(code)
    this.name = "UploadStreamError"
    this.code = code
    this.status = status
    this.ambiguousR2State = options?.ambiguousR2State ?? false
  }
}

export async function streamValidatedImageToR2(input: {
  body: ReadableStream<Uint8Array> | null
  bucket: R2Bucket
  objectKey: string
  assetId: string
  sessionId: string
  expectedSize: number
  expectedMime: AcceptedImageMime
  cacheControl: string
}): Promise<{ etag: string; sizeBytes: number }> {
  const {
    body,
    bucket,
    objectKey,
    assetId,
    sessionId,
    expectedSize,
    expectedMime,
    cacheControl,
  } = input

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
    throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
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
    customMetadata: {
      assetId,
      sessionId,
    },
  }

  if (expectedSize === header.byteLength) {
    const trailing = await reader.read(new Uint8Array(1))
    if (!trailing.done && trailing.value && trailing.value.byteLength > 0) {
      await reader.cancel().catch(() => undefined)
      throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
    }
    reader.releaseLock()

    try {
      const object = await bucket.put(objectKey, header, putOptions)
      if (!object) {
        throw new UploadStreamError("MEDIA_UPLOAD_CONFLICT", 409)
      }
      return { etag: object.etag, sizeBytes: object.size }
    } catch (error) {
      if (error instanceof UploadStreamError) throw error
      throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
        ambiguousR2State: true,
      })
    }
  }

  reader.releaseLock()

  const fixed = new FixedLengthStream(expectedSize)
  const abortController = new AbortController()
  let activeWriter: WritableStreamDefaultWriter<Uint8Array> | null = null
  let forwardedBytes = header.byteLength
  let upstreamEndedNormally = false
  let sizeExceeded = false
  let putRejectedBeforeUpstreamEnd = false

  const byteCounter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      forwardedBytes += chunk.byteLength
      if (forwardedBytes > expectedSize) {
        sizeExceeded = true
        controller.error(
          new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
        )
        return
      }
      controller.enqueue(chunk)
    },
    flush() {
      upstreamEndedNormally = true
    },
  })

  const putPromise = bucket
    .put(objectKey, fixed.readable, putOptions)
    .catch((err) => {
      if (!upstreamEndedNormally && !sizeExceeded) {
        putRejectedBeforeUpstreamEnd = true
      }
      abortController.abort(err)
      void activeWriter?.abort(err).catch(() => undefined)
      void fixed.readable.cancel(err).catch(() => undefined)
      throw err
    })

  const forward = async () => {
    if (abortController.signal.aborted) {
      await body.cancel(abortController.signal.reason).catch(() => undefined)
      throw abortController.signal.reason
    }
    const writer = fixed.writable.getWriter()
    activeWriter = writer
    try {
      await writer.write(header)
    } catch (err) {
      await writer.abort(err).catch(() => undefined)
      await body.cancel(err).catch(() => undefined)
      throw err
    } finally {
      activeWriter = null
      writer.releaseLock()
    }
    if (abortController.signal.aborted) {
      await body.cancel(abortController.signal.reason).catch(() => undefined)
      await fixed.writable
        .abort(abortController.signal.reason)
        .catch(() => undefined)
      throw abortController.signal.reason
    }
    try {
      await body
        .pipeThrough(byteCounter, { signal: abortController.signal })
        .pipeTo(fixed.writable, { signal: abortController.signal })
    } catch (err) {
      await fixed.writable.abort(err).catch(() => undefined)
      throw err
    }
  }

  const [putResult, forwardResult] = await Promise.allSettled([
    putPromise,
    forward(),
  ])

  // Exact byte-count proof:
  // 1. Upstream sent too many bytes OR ended normally with fewer than expectedSize bytes -> 400 size mismatch.
  if (sizeExceeded || (upstreamEndedNormally && forwardedBytes !== expectedSize)) {
    let cleanupFailed = false
    if (putResult.status === "fulfilled" && putResult.value) {
      try {
        await bucket.delete(objectKey)
      } catch {
        cleanupFailed = true
      }
    }
    throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400, {
      ambiguousR2State: cleanupFailed,
    })
  }

  // 2. All expected bytes were forwarded cleanly: any R2 rejection (e.g. lost ack / JSON parse error)
  //    is strictly an ambiguous storage/transport error (500, reconcilable).
  if (forwardedBytes === expectedSize && forwardResult.status === "fulfilled") {
    if (putResult.status === "rejected") {
      throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
        ambiguousR2State: true,
      })
    }
    const object = putResult.value
    if (!object) {
      throw new UploadStreamError("MEDIA_UPLOAD_CONFLICT", 409)
    }
    return { etag: object.etag, sizeBytes: object.size }
  }

  // 3. Storage rejected early while client was still streaming -> 500 ambiguous.
  if (putRejectedBeforeUpstreamEnd || putResult.status === "rejected") {
    throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
      ambiguousR2State: true,
    })
  }

  // 4. Client stream aborted/errored before reaching expectedSize -> 400.
  let cleanupFailed = false
  if (putResult.status === "fulfilled" && putResult.value) {
    try {
      await bucket.delete(objectKey)
    } catch {
      cleanupFailed = true
    }
  }
  throw new UploadStreamError("INVALID_MEDIA_FILE", 400, {
    ambiguousR2State: cleanupFailed,
  })
}
