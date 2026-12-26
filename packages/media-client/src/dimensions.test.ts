import { describe, expect, it } from "vitest"

import { parseImageDimensions } from "./dimensions.js"

function makePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24)
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  // IHDR length = 13
  buf.set([0x00, 0x00, 0x00, 0x0d], 8)
  // "IHDR"
  buf.set([0x49, 0x48, 0x44, 0x52], 12)
  const view = new DataView(buf.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return buf
}

function makeGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(10)
  buf.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0) // GIF89a
  const view = new DataView(buf.buffer)
  view.setUint16(6, width, true)
  view.setUint16(8, height, true)
  return buf
}

function makeWebpVp8X(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12) // VP8X
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  buf[24] = wMinus1 & 0xff
  buf[25] = (wMinus1 >> 8) & 0xff
  buf[26] = (wMinus1 >> 16) & 0xff
  buf[27] = hMinus1 & 0xff
  buf[28] = (hMinus1 >> 8) & 0xff
  buf[29] = (hMinus1 >> 16) & 0xff
  return buf
}

function makeWebpVp8L(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(25)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  buf.set([0x56, 0x50, 0x38, 0x4c], 12) // VP8L
  buf[20] = 0x2f
  const wMinus1 = width - 1
  const hMinus1 = height - 1
  const packed = (wMinus1 & 0x3fff) | ((hMinus1 & 0x3fff) << 14)
  buf[21] = packed & 0xff
  buf[22] = (packed >> 8) & 0xff
  buf[23] = (packed >> 16) & 0xff
  buf[24] = (packed >> 24) & 0xff
  return buf
}

function makeWebpVp8Lossy(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  buf.set([0x56, 0x50, 0x38, 0x20], 12) // "VP8 "
  buf[20] = 0x00 // keyframe bit = 0
  buf.set([0x9d, 0x01, 0x2a], 23)
  const view = new DataView(buf.buffer)
  view.setUint16(26, width & 0x3fff, true)
  view.setUint16(28, height & 0x3fff, true)
  return buf
}

function makeJpeg(
  width: number,
  height: number,
  options?: { exifOrientation?: number; littleEndianExif?: boolean; sofMarker?: number }
): Uint8Array {
  const parts: number[] = [0xff, 0xd8] // SOI

  if (options?.exifOrientation !== undefined) {
    const le = options.littleEndianExif ?? false
    const app1Payload: number[] = [
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      ...(le ? [0x49, 0x49] : [0x4d, 0x4d]), // II or MM
      ...(le ? [0x2a, 0x00] : [0x00, 0x2a]), // 42
      ...(le ? [0x08, 0x00, 0x00, 0x00] : [0x00, 0x00, 0x00, 0x08]), // IFD0 offset = 8
      ...(le ? [0x01, 0x00] : [0x00, 0x01]), // 1 entry
      // Entry: tag 0x0112, type 3 (SHORT), count 1, value = orientation
      ...(le ? [0x12, 0x01] : [0x01, 0x12]),
      ...(le ? [0x03, 0x00] : [0x00, 0x03]),
      ...(le ? [0x01, 0x00, 0x00, 0x00] : [0x00, 0x00, 0x00, 0x01]),
      ...(le
        ? [options.exifOrientation, 0x00, 0x00, 0x00]
        : [0x00, options.exifOrientation, 0x00, 0x00]),
    ]
    const len = app1Payload.length + 2
    parts.push(0xff, 0xe1, (len >> 8) & 0xff, len & 0xff, ...app1Payload)
  }

  // SOF0 / SOF2 segment
  const sofMarker = options?.sofMarker ?? 0xc0
  const sofPayload = [
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // components
  ]
  const sofLen = sofPayload.length + 2
  parts.push(0xff, sofMarker, (sofLen >> 8) & 0xff, sofLen & 0xff, ...sofPayload)
  parts.push(0xff, 0xd9) // EOI
  return new Uint8Array(parts)
}

describe("parseImageDimensions", () => {
  it("parses PNG IHDR dimensions", () => {
    expect(parseImageDimensions(makePng(1920, 1080))).toEqual({
      width: 1920,
      height: 1080,
    })
  })

  it("parses GIF dimensions", () => {
    expect(parseImageDimensions(makeGif(640, 480))).toEqual({
      width: 640,
      height: 480,
    })
  })

  it("parses WebP VP8X, VP8L, and lossy VP8 dimensions", () => {
    expect(parseImageDimensions(makeWebpVp8X(2560, 1440))).toEqual({
      width: 2560,
      height: 1440,
    })
    expect(parseImageDimensions(makeWebpVp8L(1280, 720))).toEqual({
      width: 1280,
      height: 720,
    })
    expect(parseImageDimensions(makeWebpVp8Lossy(800, 600))).toEqual({
      width: 800,
      height: 600,
    })
  })

  it("parses baseline and progressive JPEG dimensions", () => {
    expect(parseImageDimensions(makeJpeg(4032, 3024))).toEqual({
      width: 4032,
      height: 3024,
    })
    expect(
      parseImageDimensions(makeJpeg(1600, 900, { sofMarker: 0xc2 }))
    ).toEqual({
      width: 1600,
      height: 900,
    })
  })

  it("swaps JPEG width and height for EXIF orientation 5-8 (both endiannesses)", () => {
    expect(
      parseImageDimensions(
        makeJpeg(4032, 3024, { exifOrientation: 6, littleEndianExif: false })
      )
    ).toEqual({ width: 3024, height: 4032 })

    expect(
      parseImageDimensions(
        makeJpeg(4032, 3024, { exifOrientation: 8, littleEndianExif: true })
      )
    ).toEqual({ width: 3024, height: 4032 })

    // Orientation 1/3 keeps landscape dimensions
    expect(
      parseImageDimensions(
        makeJpeg(4032, 3024, { exifOrientation: 3, littleEndianExif: true })
      )
    ).toEqual({ width: 4032, height: 3024 })
  })

  it("returns null safely on truncated, mismatched, or invalid buffers", () => {
    expect(parseImageDimensions(new Uint8Array(0))).toBeNull()
    expect(parseImageDimensions(makePng(100, 100).subarray(0, 16))).toBeNull()
    expect(parseImageDimensions(makePng(0, 100))).toBeNull()
    expect(
      parseImageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01]))
    ).toBeNull()
    // Arbitrary text with an explicit expectedMime must still fail signature check
    expect(
      parseImageDimensions(
        new TextEncoder().encode("not a gif image at all"),
        "image/gif"
      )
    ).toBeNull()
    expect(parseImageDimensions(makePng(100, 100), "image/gif")).toBeNull()
  })
})
