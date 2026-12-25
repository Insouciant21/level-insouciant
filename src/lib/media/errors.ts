const MEDIA_ERROR_MESSAGES: Record<string, string> = {
  AUTH_REQUIRED: "登录状态已失效，请重新登录。",
  ARTICLE_VERSION_CONFLICT: "关联文章刚被其他操作修改，请刷新后重试。",
  INVALID_MEDIA_DISPLAY_NAME: "请输入有效的媒体显示名称。",
  INVALID_MEDIA_FILE: "请选择一张图片文件。",
  INVALID_MEDIA_SIGNATURE: "文件内容与图片格式不匹配。",
  INVALID_MEDIA_TYPE: "仅支持 JPG、PNG、WebP 和 GIF 图片。",
  MEDIA_ASSET_DELETING: "文章引用了正在删除或已删除的图片，请先移除该图片链接。",
  MEDIA_ASSET_IN_USE: "该图片仍被文章引用，无法直接删除。",
  MEDIA_ASSET_NOT_AVAILABLE: "这张图片当前不可操作。",
  MEDIA_ASSET_NOT_FOUND: "媒体资源不存在，可能已被删除。",
  MEDIA_ASSET_NOT_RETRYABLE: "这张图片当前不能重试删除。",
  MEDIA_ASSET_NOT_TRASHED: "请先将图片移入回收站，再执行彻底删除。",
  MEDIA_ASSET_VERSION_CONFLICT: "图片状态或版本已变更，请刷新后重试。",
  MEDIA_FILE_TOO_LARGE: "图片不能超过 50 MB。",
  MEDIA_PURGE_FORBIDDEN: "当前图床凭证没有永久删除权限。",
  MEDIA_REFERENCE_REWRITE_FAILED: "文章图片引用清理失败，请稍后重试。",
  MEDIA_REMOTE_MODE_DISABLED: "当前站点未启用独立图床远程模式。",
  MEDIA_REQUEST_FAILED: "媒体操作失败，请稍后重试。",
  MEDIA_SERVICE_UNAVAILABLE: "独立图床服务暂不可用或尚未配置，请稍后重试。",
  MEDIA_STORAGE_NOT_CONFIGURED: "图片存储尚未配置，请联系管理员。",
  MEDIA_UPLOAD_CONFLICT: "上传会话冲突或已被消费，请重新上传。",
  MEDIA_UPLOAD_EXPIRED: "上传会话已过期，请重新上传。",
  MEDIA_UPLOAD_NOT_COMPLETED: "文件尚未上传完成，请重试。",
  MEDIA_UPLOAD_SIZE_MISMATCH: "上传文件大小与声明不符，请重试。",
}

export function getMediaErrorMessage(
  error: unknown,
  fallback = "媒体操作失败，请稍后重试。"
): string {
  const code = error instanceof Error ? error.message : String(error ?? "")

  return MEDIA_ERROR_MESSAGES[code] ?? fallback
}

export { MEDIA_ERROR_MESSAGES }
