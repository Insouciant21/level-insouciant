import { describe, expect, it } from "vitest"
import {
  areArticleDraftsEqual,
  clearLocalArticleDraft,
  getEditorDraftStorageKey,
  readLocalArticleDraft,
  writeLocalArticleDraft,
  type ArticleEditorDraftValues,
} from "@/lib/article-editor-autosave"

const baseline: ArticleEditorDraftValues = {
  slug: "guide-demo",
  title: "初始标题",
  desc: "初始摘要",
  category: "Notes",
  tags: "astro, media",
  cover: "",
  publishedAt: "2026-12-30",
  content: "初始正文",
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k)
    },
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
  }
}

describe("article editor local autosave", () => {
  it("builds distinct case-sensitive keys for create and edit modes", () => {
    expect(getEditorDraftStorageKey("create", "")).toBe(
      "level-insouciant:editor-draft:v1:new"
    )
    expect(getEditorDraftStorageKey("edit", "My-Post")).toBe(
      "level-insouciant:editor-draft:v1:edit:My-Post"
    )
    expect(getEditorDraftStorageKey("edit", "my-post")).toBe(
      "level-insouciant:editor-draft:v1:edit:my-post"
    )
    expect(getEditorDraftStorageKey("edit", "My-Post")).not.toBe(
      getEditorDraftStorageKey("edit", "my-post")
    )
  })

  it("handles browser storage getter throwing SecurityError without crashing", () => {
    const originalWindow = globalThis.window
    const mockWindow = {}
    Object.defineProperty(mockWindow, "localStorage", {
      get() {
        throw new Error("SecurityError: access denied")
      },
      configurable: true,
    })
    Object.defineProperty(globalThis, "window", {
      value: mockWindow,
      configurable: true,
      writable: true,
    })
    try {
      expect(readLocalArticleDraft("k", baseline)).toBeNull()
      expect(
        writeLocalArticleDraft("k", { ...baseline, title: "X" }, baseline)
      ).toBeNull()
      expect(() => clearLocalArticleDraft("k")).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      })
    }
  })

  it("writes only dirty drafts, reads them back, and clears when matching baseline or expired", () => {
    const storage = createMemoryStorage()
    const key = getEditorDraftStorageKey("edit", baseline.slug)

    expect(areArticleDraftsEqual(baseline, { ...baseline })).toBe(true)
    expect(writeLocalArticleDraft(key, baseline, baseline, storage)).toBeNull()
    expect(storage.getItem(key)).toBeNull()

    const edited = { ...baseline, content: "更新后的长文内容" }
    const saved = writeLocalArticleDraft(
      key,
      edited,
      baseline,
      storage,
      new Date("2026-12-30T10:00:00.000Z")
    )
    expect(saved?.values.content).toBe("更新后的长文内容")

    const recovered = readLocalArticleDraft(
      key,
      baseline,
      storage,
      Date.parse("2026-12-30T10:05:00.000Z")
    )
    expect(recovered?.values).toEqual(edited)

    // Reverting to baseline removes the stored entry
    expect(writeLocalArticleDraft(key, baseline, baseline, storage)).toBeNull()
    expect(storage.getItem(key)).toBeNull()

    // Expired drafts (>30 days) are discarded automatically
    writeLocalArticleDraft(
      key,
      edited,
      baseline,
      storage,
      new Date("2026-01-01T00:00:00.000Z")
    )
    expect(
      readLocalArticleDraft(
        key,
        baseline,
        storage,
        Date.parse("2026-03-01T00:00:00.000Z")
      )
    ).toBeNull()
    expect(storage.getItem(key)).toBeNull()

    // Corrupt payloads fail safely
    storage.setItem(key, "{bad-json")
    expect(readLocalArticleDraft(key, baseline, storage)).toBeNull()

    storage.setItem(key, JSON.stringify({ version: 1 }))
    clearLocalArticleDraft(key, storage)
    expect(storage.getItem(key)).toBeNull()
  })
})
