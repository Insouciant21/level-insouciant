import type { AcceptedImageMime } from "./types.js"
import { detectImageSignature } from "./validation.js"

export const MAX_DIMENSION_PROBE_BYTES = 64 * 1024
const MAX_REASONABLE_DIMENSION = 65_535

export type ImageDimensions = {
  width: number
  height: number
}

function isValidDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_REASONABLE_DIMENSION &&
    height <= MAX_REASONABLE_DIMENSION
  )
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  )
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | null {
  // 8-byte PNG signature + 4-byte length + 4-byte "IHDR" + 4-byte width + 4-byte height
  if (bytes.length < 24) return null
  if (
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52 // R
  ) {
    return null
  }
  const width = readU32BE(bytes, 16)
  const height = readU32BE(bytes, 20)
  return isValidDimensions(width, height) ? { width, height } : null
}

function parseGifDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null
  const width = readU16LE(bytes, 6)
  const height = readU16LE(bytes, 8)
  return isValidDimensions(width, height) ? { width, height } : null
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  // Minimum RIFF header (12) + chunk header (8)
  if (bytes.length < 20) return null
  const c0 = bytes[12]
  const c1 = bytes[13]
  const c2 = bytes[14]
  const c3 = bytes[15]

  // "VP8X" extended WebP: canvas width-1 (24-bit LE) at 24..26, height-1 at 27..29
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    if (bytes.length < 30) return null
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    return isValidDimensions(width, height) ? { width, height } : null
  }

  // "VP8L" lossless WebP: signature byte 0x2F at 20, packed 14-bit (w-1) & (h-1) at 21..24
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null
    const b0 = bytes[21]!
    const b1 = bytes[22]!
    const b2 = bytes[23]!
    const b3 = bytes[24]!
    const width = 1 + (((b1 & 0x3f) << 8) | b0)
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
    return isValidDimensions(width, height) ? { width, height } : null
  }

  // "VP8 " lossy WebP: 3-byte frame tag at 20..22, start code 9D 01 2A at 23..25,
  // 14-bit LE width at 26..27, 14-bit LE height at 28..29
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    if (bytes.length < 30) return null
    // Keyframe bit (bit 0 of byte 20) must be 0
    if ((bytes[20]! & 0x01) !== 0) return null
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null
    }
    const width = readU16LE(bytes, 26) & 0x3fff
    const height = readU16LE(bytes, 28) & 0x3fff
    return isValidDimensions(width, height) ? { width, height } : null
  }

  return null
}

function parseExifOrientation(
  bytes: Uint8Array,
  segmentStart: number,
  segmentEnd: number
): number | null {
  // Expect "Exif\0\0" header followed by TIFF header (8 bytes)
  if (segmentEnd - segmentStart < 14) return null
  if (
    bytes[segmentStart] !== 0x45 || // E
    bytes[segmentStart + 1] !== 0x78 || // x
    bytes[segmentStart + 2] !== 0x69 || // i
    bytes[segmentStart + 3] !== 0x66 || // f
    bytes[segmentStart + 4] !== 0x00 ||
    bytes[segmentStart + 5] !== 0x00
  ) {
    return null
  }

  const tiffStart = segmentStart + 6
  const byteOrder0 = bytes[tiffStart]
  const byteOrder1 = bytes[tiffStart + 1]
  let littleEndian: boolean
  if (byteOrder0 === 0x49 && byteOrder1 === 0x49) {
    littleEndian = true
  } else if (byteOrder0 === 0x4d && byteOrder1 === 0x4d) {
    littleEndian = false
  } else {
    return null
  }

  const read16 = (off: number) =>
    littleEndian ? readU16LE(bytes, off) : readU16BE(bytes, off)
  const read32 = (off: number) =>
    littleEndian ? readU32LE(bytes, off) : readU32BE(bytes, off)

  if (read16(tiffStart + 2) !== 0x002a) return null
  const ifd0Offset = read32(tiffStart + 4)
  const ifd0Start = tiffStart + ifd0Offset
  if (ifd0Start < tiffStart || ifd0Start + 2 > segmentEnd) return null

  const entryCount = read16(ifd0Start)
  const entriesStart = ifd0Start + 2
  const maxEntries = Math.min(entryCount, 256)

  for (let i = 0; i < maxEntries; i += 1) {
    const entryOffset = entriesStart + i * 12
    if (entryOffset + 12 > segmentEnd) break
    const tag = read16(entryOffset)
    if (tag === 0x0112) {
      const type = read16(entryOffset + 2)
      const count = read32(entryOffset + 4)
      if (type === 3 && count === 1) {
        const value = read16(entryOffset + 8)
        return value >= 1 && value <= 8 ? value : null
      }
      return null
    }
  }

  return null
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

function parseJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null
  }

  let offset = 2
  let orientation: number | null = null

  while (offset + 1 < bytes.length) {
    // Advance to next 0xFF marker prefix
    if (bytes[offset] !== 0xff) {
      return null
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1
    }
    if (offset >= bytes.length) return null

    const marker = bytes[offset]!
    offset += 1

    // Standalone markers without length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    // End of image or Start of Scan (compressed image data follows)
    if (marker === 0xd9 || marker === 0xda) {
      return null
    }

    if (offset + 2 > bytes.length) return null
    const segmentLength = readU16BE(bytes, offset)
    if (segmentLength < 2) return null

    const dataStart = offset + 2
    const nextOffset = offset + segmentLength
    if (nextOffset > bytes.length) {
      // Even if a non-SOF segment is truncated by our probe buffer, we can't safely skip past it
      if (isJpegSofMarker(marker) && dataStart + 5 <= bytes.length) {
        const height = readU16BE(bytes, dataStart + 1)
        const width = readU16BE(bytes, dataStart + 3)
        if (!isValidDimensions(width, height)) return null
        return orientation !== null && orientation >= 5 && orientation <= 8
          ? { width: height, height: width }
          : { width, height }
      }
      return null
    }

    if (marker === 0xe1 && orientation === null) {
      orientation = parseExifOrientation(bytes, dataStart, nextOffset)
    } else if (isJpegSofMarker(marker)) {
      if (segmentLength < 7) return null
      const height = readU16BE(bytes, dataStart + 1)
      const width = readU16BE(bytes, dataStart + 3)
      if (!isValidDimensions(width, height)) return null
      return orientation !== null && orientation >= 5 && orientation <= 8
        ? { width: height, height: width }
        : { width, height }
    }

    offset = nextOffset
  }

  return null
}

/**
 * Losslessly parses pixel dimensions from the leading bytes of PNG, GIF, WebP,
 * or JPEG images with zero external dependencies. Never throws.
 * For JPEGs with EXIF Orientation 5-8, returns visual (auto-oriented) dimensions.
 */
export function parseImageDimensions(
  bytes: Uint8Array,
  expectedMime?: AcceptedImageMime
): ImageDimensions | null {
  try {
    const detected = detectImageSignature(bytes)
    if (!detected) return null
    if (expectedMime && detected !== expectedMime) return null
    switch (detected) {
      case "image/png":
        return parsePngDimensions(bytes)
      case "image/gif":
        return parseGifDimensions(bytes)
      case "image/webp":
        return parseWebpDimensions(bytes)
      case "image/jpeg":
        return parseJpegDimensions(bytes)
      default:
        return null
    }
  } catch {
    return null
  }
}
