import {
  MAX_DIMENSION_PROBE_BYTES,
  parseImageDimensions,
  validateImageSignature,
  type AcceptedImageMime,
} from "@level-insouciant/media-client"

import { bytesToHex, sha256HexBytes } from "./crypto"

export class UploadStreamError extends Error {
  readonly code: string
  readonly status: 400 | 409 | 500
  readonly ambiguousR2State: boolean
  readonly cleanupOnly: boolean

  constructor(
    code: string,
    status: 400 | 409 | 500,
    options?: { ambiguousR2State?: boolean; cleanupOnly?: boolean }
  ) {
    super(code)
    this.name = "UploadStreamError"
    this.code = code
    this.status = status
    this.ambiguousR2State = options?.ambiguousR2State ?? false
    this.cleanupOnly = options?.cleanupOnly ?? false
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
}): Promise<{
  etag: string
  sizeBytes: number
  width: number | null
  height: number | null
  sha256: string
}> {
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
    try {
      const trailing = await reader.read(new Uint8Array(1))
      if (!trailing.done && trailing.value && trailing.value.byteLength > 0) {
        await reader.cancel().catch(() => undefined)
        throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
      }
    } catch (error) {
      if (error instanceof UploadStreamError) throw error
      await reader.cancel().catch(() => undefined)
      throw new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
    }
    reader.releaseLock()

    try {
      const object = await bucket.put(objectKey, header, putOptions)
      if (!object) {
        throw new UploadStreamError("MEDIA_UPLOAD_CONFLICT", 409)
      }
      const dims = parseImageDimensions(header, expectedMime)
      const sha256 = await sha256HexBytes(header)
      return {
        etag: object.etag,
        sizeBytes: object.size,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        sha256,
      }
    } catch (error) {
      if (error instanceof UploadStreamError) throw error
      throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
        ambiguousR2State: true,
      })
    }
  }

  reader.releaseLock()

  const fixed = new FixedLengthStream(expectedSize)
  const digestStream = new crypto.DigestStream("SHA-256")
  const digestWriter = digestStream.getWriter()
  // Attach rejection handler upfront so aborts never surface as unhandled rejections
  void digestStream.digest.catch(() => undefined)
  const abortController = new AbortController()
  let activeWriter: WritableStreamDefaultWriter<Uint8Array> | null = null
  let forwardedBytes = header.byteLength
  const probeLimit = Math.min(expectedSize, MAX_DIMENSION_PROBE_BYTES)
  const probeBuffer = new Uint8Array(probeLimit)
  probeBuffer.set(header.subarray(0, probeLimit), 0)
  let probeFilled = Math.min(header.byteLength, probeLimit)
  let heldTailByte: Uint8Array | null = null
  let upstreamEndedNormally = false
  let upstreamErroredBeforeSize = false
  let downstreamErrored = false
  let sizeExceeded = false
  let putRejectedBeforeUpstreamEnd = false

  // Hold the final 1 byte until EOF (flush) so a delayed oversized trailing chunk
  // can NEVER allow R2 to commit a full expectedSize object before rejection.
  const byteCounter = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (chunk.byteLength === 0) return
      if (probeFilled < probeLimit) {
        const remaining = probeLimit - probeFilled
        const take = Math.min(remaining, chunk.byteLength)
        probeBuffer.set(chunk.subarray(0, take), probeFilled)
        probeFilled += take
      }
      forwardedBytes += chunk.byteLength
      if (forwardedBytes > expectedSize) {
        sizeExceeded = true
        heldTailByte = null
        await digestWriter.abort().catch(() => undefined)
        controller.error(
          new UploadStreamError("MEDIA_UPLOAD_SIZE_MISMATCH", 400)
        )
        return
      }
      await digestWriter.write(chunk)
      if (forwardedBytes === expectedSize) {
        heldTailByte = chunk.slice(chunk.byteLength - 1)
        if (chunk.byteLength > 1) {
          controller.enqueue(chunk.subarray(0, chunk.byteLength - 1))
        }
        return
      }
      controller.enqueue(chunk)
    },
    async flush(controller) {
      upstreamEndedNormally = true
      await digestWriter.close().catch(() => undefined)
      if (heldTailByte) {
        const tail = heldTailByte
        heldTailByte = null
        controller.enqueue(tail)
      }
    },
  })

  const putPromise = bucket
    .put(objectKey, fixed.readable, putOptions)
    .catch((err) => {
      if (
        !upstreamEndedNormally &&
        !upstreamErroredBeforeSize &&
        !sizeExceeded
      ) {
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
      await digestWriter.write(header)
      await writer.write(header)
    } catch (err) {
      await digestWriter.abort(err).catch(() => undefined)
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

    // Split into two pipeTo hops with preventAbort on the upstream hop so a
    // client-side source error rejects upstreamHop FIRST (before byteCounter
    // aborts fixed.writable and causes bucket.put() to reject).
    const upstreamHop = body
      .pipeTo(byteCounter.writable, {
        preventAbort: true,
        signal: abortController.signal,
      })
      .catch((err) => {
        if (
          !abortController.signal.aborted &&
          !downstreamErrored &&
          !sizeExceeded &&
          !upstreamEndedNormally
        ) {
          upstreamErroredBeforeSize = true
        }
        void byteCounter.writable.abort(err).catch(() => undefined)
        void fixed.writable.abort(err).catch(() => undefined)
        throw err
      })

    const downstreamHop = byteCounter.readable
      .pipeTo(fixed.writable, { signal: abortController.signal })
      .catch((err) => {
        if (!upstreamErroredBeforeSize && !sizeExceeded) {
          downstreamErrored = true
          abortController.abort(err)
        }
        void fixed.writable.abort(err).catch(() => undefined)
        throw err
      })

    const [upRes, downRes] = await Promise.allSettled([
      upstreamHop,
      downstreamHop,
    ])
    if (upRes.status === "rejected") throw upRes.reason
    if (downRes.status === "rejected") throw downRes.reason
  }

  const [putResult, forwardResult] = await Promise.allSettled([
    putPromise,
    forward(),
  ])

  // 1. Oversized stream or short stream (normal EOF or client-side source error before expectedSize) -> 400.
  if (
    sizeExceeded ||
    upstreamErroredBeforeSize ||
    (upstreamEndedNormally && forwardedBytes !== expectedSize)
  ) {
    await digestWriter.abort().catch(() => undefined)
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
      cleanupOnly: cleanupFailed,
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
    const dims = parseImageDimensions(
      probeBuffer.subarray(0, probeFilled),
      expectedMime
    )
    const digestBuf = await digestStream.digest
    return {
      etag: object.etag,
      sizeBytes: object.size,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      sha256: bytesToHex(new Uint8Array(digestBuf)),
    }
  }

  // 3. Storage rejected early while client was still streaming -> 500 ambiguous.
  if (putRejectedBeforeUpstreamEnd || putResult.status === "rejected") {
    await digestWriter.abort().catch(() => undefined)
    throw new UploadStreamError("MEDIA_REQUEST_FAILED", 500, {
      ambiguousR2State: true,
    })
  }

  // 4. Fallback client stream abort before expectedSize -> 400.
  await digestWriter.abort().catch(() => undefined)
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
    cleanupOnly: cleanupFailed,
  })
}
