import { useCallback, useState } from "react"

import {
  computeTargetDimensions,
  DEFAULT_PREPROCESS_SETTINGS,
  isAnimatedImageBytes,
  MAX_DIMENSION_OPTIONS,
  parsePreprocessSettingsJson,
  PROCESSABLE_IMAGE_MIMES,
  rewriteFilenameExtension,
  shouldPreprocessMime,
  type UploadPreprocessSettings,
} from "./image-preprocess-utils"

export {
  computeTargetDimensions,
  DEFAULT_PREPROCESS_SETTINGS,
  isAnimatedImageBytes,
  MAX_DIMENSION_OPTIONS,
  parsePreprocessSettingsJson,
  rewriteFilenameExtension,
  shouldPreprocessMime,
  type UploadPreprocessSettings,
}

const STORAGE_KEY = "moeblue-studio:upload-preprocess:v1"

function getSafeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

export function loadPreprocessSettings(): UploadPreprocessSettings {
  const storage = getSafeStorage()
  if (!storage) return DEFAULT_PREPROCESS_SETTINGS
  try {
    return parsePreprocessSettingsJson(storage.getItem(STORAGE_KEY))
  } catch {
    return DEFAULT_PREPROCESS_SETTINGS
  }
}

export function savePreprocessSettings(
  settings: UploadPreprocessSettings
): void {
  const storage = getSafeStorage()
  if (!storage) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(settings))
  } catch {
    // Ignore restricted/full storage errors
  }
}

export function useUploadPreprocessSettings() {
  const [settings, setSettings] = useState<UploadPreprocessSettings>(() =>
    loadPreprocessSettings()
  )

  const updateSettings = useCallback(
    (
      updater:
        | Partial<UploadPreprocessSettings>
        | ((prev: UploadPreprocessSettings) => UploadPreprocessSettings)
    ) => {
      setSettings((prev) => {
        const next =
          typeof updater === "function" ? updater(prev) : { ...prev, ...updater }
        savePreprocessSettings(next)
        return next
      })
    },
    []
  )

  return { settings, updateSettings }
}

async function decodeImageSource(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      })
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      }
    } catch {
      // Fall back to HTMLImageElement below
    }
  }

  return await new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      })
    }
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error("IMAGE_DECODE_FAILED"))
    }
    img.src = objectUrl
  })
}

async function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return await new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality)
  })
}

const ANIMATION_HEADER_PROBE_BYTES = 512 * 1024

/**
 * Browser-native pre-upload image processor:
 * - Always skips animated images (GIF, APNG, animated WebP) so multi-frame
 *   animations are never flattened to a single static frame.
 * - Re-encodes static JPEG/PNG/WebP via Canvas to strip EXIF/GPS metadata
 *   while preserving visual orientation (`imageOrientation: "from-image"`).
 * - Optionally converts to WebP and/or downscales to `maxDimension`.
 * - Fail-safe: any browser decode/canvas error returns the original File untouched.
 */
export async function preprocessImageForUpload(
  file: File,
  settings: UploadPreprocessSettings,
  options?: { maxBytes?: number }
): Promise<{ file: File; modified: boolean }> {
  if (!shouldPreprocessMime(file.type, settings)) {
    return { file, modified: false }
  }

  if (typeof document === "undefined") {
    return { file, modified: false }
  }

  if (file.type === "image/png" || file.type === "image/webp") {
    try {
      const headerSlice = file.slice(
        0,
        Math.min(file.size, ANIMATION_HEADER_PROBE_BYTES)
      )
      const headerBytes = new Uint8Array(await headerSlice.arrayBuffer())
      if (isAnimatedImageBytes(headerBytes, file.type)) {
        return { file, modified: false }
      }
    } catch {
      return { file, modified: false }
    }
  }

  let decoded: Awaited<ReturnType<typeof decodeImageSource>> | null = null
  try {
    decoded = await decodeImageSource(file)
    if (decoded.width <= 0 || decoded.height <= 0) {
      return { file, modified: false }
    }

    const { width, height, resized } = computeTargetDimensions(
      decoded.width,
      decoded.height,
      settings.maxDimension
    )

    const targetMime = settings.convertToWebp ? "image/webp" : file.type
    if (!settings.stripExif && !resized && targetMime === file.type) {
      return { file, modified: false }
    }

    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) {
      return { file, modified: false }
    }

    ctx.drawImage(decoded.source, 0, 0, width, height)

    let blob = await encodeCanvasBlob(canvas, targetMime, settings.quality)
    // Some older browsers ignore "image/webp" and silently fall back to PNG.
    if (
      blob &&
      targetMime === "image/webp" &&
      blob.type !== "image/webp" &&
      file.type !== "image/png"
    ) {
      blob = await encodeCanvasBlob(canvas, file.type, settings.quality)
    }

    if (!blob || blob.size <= 0) {
      return { file, modified: false }
    }

    const actualMime = PROCESSABLE_IMAGE_MIMES.has(blob.type)
      ? blob.type
      : file.type

    // Guard against re-encoding accidentally exceeding the server upload size limit
    // when the original file itself was within the limit.
    if (
      options?.maxBytes &&
      blob.size > options.maxBytes &&
      file.size <= options.maxBytes
    ) {
      return { file, modified: false }
    }

    const nextName =
      actualMime !== file.type
        ? rewriteFilenameExtension(file.name, actualMime)
        : file.name

    const processedFile = new File([blob], nextName, {
      type: actualMime,
      lastModified: file.lastModified,
    })
    return { file: processedFile, modified: true }
  } catch {
    return { file, modified: false }
  } finally {
    decoded?.cleanup()
  }
}
