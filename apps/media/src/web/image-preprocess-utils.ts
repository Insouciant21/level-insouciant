export type UploadPreprocessSettings = {
  /** Strip EXIF / GPS / camera metadata via canvas re-encode (skips GIF). Default: true. */
  stripExif: boolean
  /** Convert static JPEG/PNG to WebP before upload. Default: false. */
  convertToWebp: boolean
  /** Optional max width/height cap in pixels (never upscales). Default: null. */
  maxDimension: number | null
  /** Lossy encoder quality for JPEG/WebP (0.5–1.0). Default: 0.9. */
  quality: number
}

export const DEFAULT_PREPROCESS_SETTINGS: UploadPreprocessSettings = {
  stripExif: true,
  convertToWebp: false,
  maxDimension: null,
  quality: 0.9,
}

export const MAX_DIMENSION_OPTIONS: Array<{
  value: number | null
  label: string
}> = [
  { value: null, label: "保持原尺寸" },
  { value: 2560, label: "≤ 2560px" },
  { value: 1920, label: "≤ 1920px" },
  { value: 1440, label: "≤ 1440px" },
]

const ALLOWED_DIMENSIONS = new Set<number | null>([null, 2560, 1920, 1440])
export const PROCESSABLE_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
])

export function parsePreprocessSettingsJson(
  raw: string | null | undefined
): UploadPreprocessSettings {
  if (!raw) return DEFAULT_PREPROCESS_SETTINGS
  try {
    const parsed = JSON.parse(raw) as Partial<UploadPreprocessSettings>
    const maxDim = ALLOWED_DIMENSIONS.has(parsed.maxDimension ?? null)
      ? (parsed.maxDimension ?? null)
      : null
    const quality =
      typeof parsed.quality === "number" &&
      parsed.quality >= 0.5 &&
      parsed.quality <= 1
        ? parsed.quality
        : DEFAULT_PREPROCESS_SETTINGS.quality
    return {
      stripExif:
        typeof parsed.stripExif === "boolean"
          ? parsed.stripExif
          : DEFAULT_PREPROCESS_SETTINGS.stripExif,
      convertToWebp:
        typeof parsed.convertToWebp === "boolean"
          ? parsed.convertToWebp
          : DEFAULT_PREPROCESS_SETTINGS.convertToWebp,
      maxDimension: maxDim,
      quality,
    }
  } catch {
    return DEFAULT_PREPROCESS_SETTINGS
  }
}

export function shouldPreprocessMime(
  mimeType: string,
  settings: UploadPreprocessSettings
): boolean {
  if (!PROCESSABLE_IMAGE_MIMES.has(mimeType)) {
    return false
  }
  return (
    settings.stripExif ||
    settings.convertToWebp ||
    settings.maxDimension !== null
  )
}

export function computeTargetDimensions(
  width: number,
  height: number,
  maxDimension: number | null
): { width: number; height: number; resized: boolean } {
  if (!maxDimension || maxDimension <= 0) {
    return { width, height, resized: false }
  }
  const longest = Math.max(width, height)
  if (longest <= maxDimension) {
    return { width, height, resized: false }
  }
  const scale = maxDimension / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  }
}

export function rewriteFilenameExtension(
  filename: string,
  targetMime: string
): string {
  const ext =
    targetMime === "image/webp"
      ? ".webp"
      : targetMime === "image/jpeg"
        ? ".jpg"
        : targetMime === "image/png"
          ? ".png"
          : null
  if (!ext) return filename
  const trimmed = filename.trim() || "image"
  const replaced = trimmed.replace(/\.(jpe?g|png|webp)$/i, ext)
  return replaced.toLowerCase().endsWith(ext) ? replaced : `${replaced}${ext}`
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0
  )
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  )
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) * 0x1000000)) >>>
    0
  )
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/**
 * Detects animated GIF, APNG (`acTL` chunk before first `IDAT`), and animated
 * WebP (`VP8X` animation flag 0x02 or `ANIM`/`ANMF` chunks) so canvas
 * re-encoding never flattens multi-frame animations into static images.
 */
export function isAnimatedImageBytes(
  bytes: Uint8Array,
  mimeType: string
): boolean {
  if (mimeType === "image/gif") {
    return true
  }

  if (mimeType === "image/png") {
    if (bytes.length < 8) return false
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
      if (bytes[i] !== PNG_SIGNATURE[i]) return false
    }
    let offset = 8
    while (offset + 8 <= bytes.length) {
      const length = readUint32BE(bytes, offset)
      const type = readAscii4(bytes, offset + 4)
      if (type === "acTL") return true
      if (type === "IDAT" || type === "IEND") return false
      const nextOffset = offset + 12 + length
      if (nextOffset <= offset) break
      offset = nextOffset
    }
    return false
  }

  if (mimeType === "image/webp") {
    if (bytes.length < 12) return false
    if (readAscii4(bytes, 0) !== "RIFF" || readAscii4(bytes, 8) !== "WEBP") {
      return false
    }
    let offset = 12
    while (offset + 8 <= bytes.length) {
      const fourcc = readAscii4(bytes, offset)
      const chunkSize = readUint32LE(bytes, offset + 4)
      if (fourcc === "VP8X") {
        // Animation flag is bit 1 (0x02) of the first payload byte.
        if (offset + 8 < bytes.length && ((bytes[offset + 8] ?? 0) & 0x02) !== 0) {
          return true
        }
      } else if (fourcc === "ANIM" || fourcc === "ANMF") {
        return true
      }
      const paddedSize = chunkSize + (chunkSize & 1)
      const nextOffset = offset + 8 + paddedSize
      if (nextOffset <= offset) break
      offset = nextOffset
    }
    return false
  }

  return false
}

export function summarizeBatchUnlinkSelection(
  items: ReadonlyArray<{ id: string; refCount?: number }>
): {
  selectedRefCount: number
  uniqueObjectCount: number
  sharedObjectCount: number
  zeroRefObjectCount: number
} {
  const byObject = new Map<
    string,
    { selectedRefs: number; maxKnownRefs: number }
  >()
  for (const item of items) {
    const known = Math.max(1, item.refCount ?? 1)
    const entry = byObject.get(item.id)
    if (entry) {
      entry.selectedRefs += 1
      if (known > entry.maxKnownRefs) entry.maxKnownRefs = known
    } else {
      byObject.set(item.id, { selectedRefs: 1, maxKnownRefs: known })
    }
  }

  let sharedObjectCount = 0
  let zeroRefObjectCount = 0
  for (const entry of byObject.values()) {
    const remaining = Math.max(0, entry.maxKnownRefs - entry.selectedRefs)
    if (remaining > 0) {
      sharedObjectCount += 1
    } else {
      zeroRefObjectCount += 1
    }
  }

  return {
    selectedRefCount: items.length,
    uniqueObjectCount: byObject.size,
    sharedObjectCount,
    zeroRefObjectCount,
  }
}
