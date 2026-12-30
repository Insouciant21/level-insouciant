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
