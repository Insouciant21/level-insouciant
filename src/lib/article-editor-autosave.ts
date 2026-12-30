export type ArticleEditorDraftValues = {
  slug: string
  title: string
  desc: string
  category: string
  tags: string
  cover: string
  publishedAt: string
  content: string
  seriesId?: string
  seriesOrder?: string
}

export type StoredArticleDraft = {
  version: 1
  savedAt: string
  values: ArticleEditorDraftValues
}

const STORAGE_PREFIX = "level-insouciant:editor-draft:v1:"
const MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000

const REQUIRED_DRAFT_FIELDS: ReadonlyArray<keyof ArticleEditorDraftValues> = [
  "slug",
  "title",
  "desc",
  "category",
  "tags",
  "cover",
  "publishedAt",
  "content",
]

const ALL_DRAFT_FIELDS: ReadonlyArray<keyof ArticleEditorDraftValues> = [
  ...REQUIRED_DRAFT_FIELDS,
  "seriesId",
  "seriesOrder",
]

export function getEditorDraftStorageKey(
  mode: "create" | "edit",
  slug: string
): string {
  if (mode === "create") {
    return `${STORAGE_PREFIX}new`
  }
  return `${STORAGE_PREFIX}edit:${slug.trim()}`
}

function getBrowserLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

export function areArticleDraftsEqual(
  a: ArticleEditorDraftValues,
  b: ArticleEditorDraftValues
): boolean {
  for (const field of ALL_DRAFT_FIELDS) {
    if ((a[field] ?? "") !== (b[field] ?? "")) return false
  }
  return true
}

function isValidDraftValues(value: unknown): value is ArticleEditorDraftValues {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  if (!REQUIRED_DRAFT_FIELDS.every((field) => typeof record[field] === "string")) {
    return false
  }
  return (
    (record.seriesId === undefined || typeof record.seriesId === "string") &&
    (record.seriesOrder === undefined || typeof record.seriesOrder === "string")
  )
}

export function readLocalArticleDraft(
  storageKey: string,
  baseline: ArticleEditorDraftValues,
  storage?: Storage | null,
  nowMs: number = Date.now()
): StoredArticleDraft | null {
  const targetStorage =
    storage === undefined ? getBrowserLocalStorage() : storage
  if (!targetStorage) return null
  try {
    const raw = targetStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredArticleDraft>
    if (
      parsed.version !== 1 ||
      typeof parsed.savedAt !== "string" ||
      !isValidDraftValues(parsed.values)
    ) {
      return null
    }
    const savedAtMs = Date.parse(parsed.savedAt)
    if (Number.isNaN(savedAtMs) || nowMs - savedAtMs > MAX_DRAFT_AGE_MS) {
      targetStorage.removeItem(storageKey)
      return null
    }
    if (areArticleDraftsEqual(parsed.values, baseline)) {
      return null
    }
    return {
      version: 1,
      savedAt: parsed.savedAt,
      values: parsed.values,
    }
  } catch {
    return null
  }
}

export function writeLocalArticleDraft(
  storageKey: string,
  values: ArticleEditorDraftValues,
  baseline: ArticleEditorDraftValues,
  storage?: Storage | null,
  now: Date = new Date()
): StoredArticleDraft | null {
  const targetStorage =
    storage === undefined ? getBrowserLocalStorage() : storage
  if (!targetStorage) return null
  try {
    if (areArticleDraftsEqual(values, baseline)) {
      targetStorage.removeItem(storageKey)
      return null
    }
    const entry: StoredArticleDraft = {
      version: 1,
      savedAt: now.toISOString(),
      values,
    }
    targetStorage.setItem(storageKey, JSON.stringify(entry))
    return entry
  } catch {
    return null
  }
}

export function clearLocalArticleDraft(
  storageKey: string,
  storage?: Storage | null
): void {
  const targetStorage =
    storage === undefined ? getBrowserLocalStorage() : storage
  if (!targetStorage) return
  try {
    targetStorage.removeItem(storageKey)
  } catch {
    // Ignore storage failures in private browsing / restricted environments
  }
}

export function formatAutosaveTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}
