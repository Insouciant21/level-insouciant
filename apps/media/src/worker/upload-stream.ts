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

function isLengthMismatchError(reason: unknown): boolean {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "")
  return /length|expected|short|fixedlengthstream|more bytes|fewer bytes|truncated|did not receive/i.test(
    msg
  )
}

function classifyStreamForwardError(reason: unknown): {
  code: string
  status: 400 | 500
} {
  if (isLengthMismatchError(reason)) {
    return { code: "MEDIA_UPLOAD_SIZE_MISMATCH", status: 400 }
  }
  return { code: "INVALID_MEDIA_FILE", status: 400 }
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
  let putRejected = false

  const putPromise = bucket
    .put(objectKey, fixed.readable, putOptions)
    .catch((err) => {
      putRejected = true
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
      await body.pipeTo(fixed.writable, { signal: abortController.signal })
    } catch (err) {
      await fixed.writable.abort(err).catch(() => undefined)
      throw err
    }
  }

  const [putResult, forwardResult] = await Promise.allSettled([
    putPromise,
    forward(),
  ])

  // Check FixedLengthStream length mismatch BEFORE generic storage 500:
  // a short/long body causes FixedLengthStream to error both readable (put) and writable (forward).
  if (
    (forwardResult.status === "rejected" &&
      isLengthMismatchError(forwardResult.reason)) ||
    (putResult.status === "rejected" && isLengthMismatchError(putResult.reason))
  ) {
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

  if (putResult.status === "rejected" && putRejected) {
    throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
      ambiguousR2State: true,
    })
  }

  if (forwardResult.status === "rejected") {
    let cleanupFailed = false
    if (putResult.status === "fulfilled" && putResult.value) {
      try {
        await bucket.delete(objectKey)
      } catch {
        cleanupFailed = true
      }
    }
    const { code, status } = classifyStreamForwardError(forwardResult.reason)
    throw new UploadStreamError(code, status, {
      ambiguousR2State: cleanupFailed || putResult.status === "rejected",
    })
  }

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
