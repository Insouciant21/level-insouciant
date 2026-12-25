export function getMediaServiceErrorResponse(error: unknown): Response {
  const code = error instanceof Error ? error.message : "MEDIA_REQUEST_FAILED"

  if (
    code === "INVALID_MEDIA_DISPLAY_NAME" ||
    code === "INVALID_MEDIA_FILE" ||
    code === "MEDIA_FILE_TOO_LARGE" ||
    code === "INVALID_MEDIA_TYPE" ||
    code === "INVALID_MEDIA_SIGNATURE" ||
    code === "MEDIA_UPLOAD_SIZE_MISMATCH"
  ) {
    return Response.json({ error: code }, { status: 400 })
  }

  if (code === "MEDIA_PURGE_FORBIDDEN") {
    return Response.json({ error: code }, { status: 403 })
  }

  if (code === "MEDIA_ASSET_NOT_FOUND" || code === "MEDIA_UPLOAD_NOT_FOUND") {
    return Response.json({ error: code }, { status: 404 })
  }

  if (code === "MEDIA_UPLOAD_EXPIRED") {
    return Response.json({ error: code }, { status: 410 })
  }

  if (
    code === "MEDIA_ASSET_NOT_AVAILABLE" ||
    code === "MEDIA_ASSET_NOT_RETRYABLE" ||
    code === "MEDIA_ASSET_NOT_TRASHED" ||
    code === "MEDIA_ASSET_IN_USE" ||
    code === "MEDIA_ASSET_DELETING" ||
    code === "MEDIA_REFERENCE_REWRITE_FAILED" ||
    code === "ARTICLE_VERSION_CONFLICT" ||
    code === "MEDIA_UPLOAD_CONFLICT" ||
    code === "MEDIA_UPLOAD_NOT_COMPLETED" ||
    code === "MEDIA_REMOTE_MODE_DISABLED" ||
    code === "MEDIA_ASSET_VERSION_CONFLICT"
  ) {
    return Response.json({ error: code }, { status: 409 })
  }

  if (
    code === "MEDIA_STORAGE_NOT_CONFIGURED" ||
    code === "MEDIA_SERVICE_UNAVAILABLE"
  ) {
    return Response.json({ error: code }, { status: 503 })
  }

  return Response.json({ error: "MEDIA_REQUEST_FAILED" }, { status: 500 })
}
