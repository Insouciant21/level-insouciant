#!/usr/bin/env node
/**
 * Typora & CLI uploader for Moeblue Media Service.
 *
 * Reads MEDIA_SERVICE_URL and MEDIA_SERVICE_TOKEN from environment variables.
 * Uploads one or more image files via short-lived streaming binary PUT sessions
 * in exact input order, printing one public URL per line to stdout (Typora contract)
 * and diagnostic logs to stderr.
 */
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import {
  createMediaServiceClient,
  uploadDirectBytes,
} from "@level-insouciant/media-client"

/** @typedef {import("@level-insouciant/media-client").AcceptedImageMime} AcceptedImageMime */

/** @type {Record<string, AcceptedImageMime>} */
const EXT_TO_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
}

const baseUrl = process.env.MEDIA_SERVICE_URL?.trim()
const token = process.env.MEDIA_SERVICE_TOKEN?.trim()
const filePaths = process.argv.slice(2)

if (!baseUrl || !token) {
  console.error("Missing MEDIA_SERVICE_URL or MEDIA_SERVICE_TOKEN")
  process.exit(1)
}

if (filePaths.length === 0) {
  console.error("Usage: upload-cli.mjs <image1> [image2 ...]")
  process.exit(1)
}

const client = createMediaServiceClient({ baseUrl, token })
const urls = []

for (const filePath of filePaths) {
  const ext = path.extname(filePath).toLowerCase()
  const mimeType = Object.prototype.hasOwnProperty.call(EXT_TO_MIME, ext)
    ? EXT_TO_MIME[ext]
    : undefined
  if (!mimeType) {
    console.error(`Unsupported file extension: ${filePath}`)
    process.exit(1)
  }

  const info = await stat(filePath)
  const filename = path.basename(filePath)
  const bytes = await readFile(filePath)

  const session = await client.createUploadSession({
    filename,
    mimeType,
    sizeBytes: info.size,
  })

  if (!session.uploadToken) {
    console.error(`Upload session missing uploadToken for ${filename}`)
    process.exit(1)
  }

  const asset = await uploadDirectBytes({
    uploadUrl: session.uploadUrl,
    uploadToken: session.uploadToken,
    body: new Uint8Array(bytes),
    contentType: mimeType,
  })

  console.error(`Uploaded ${filename} -> ${asset.publicUrl}`)
  urls.push(asset.publicUrl)
}

for (const url of urls) {
  process.stdout.write(`${url}\n`)
}
