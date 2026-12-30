// @vitest-environment jsdom
import * as React from "react"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const runClientFormActionMock = vi.fn()

vi.mock("@/lib/client-form-actions", () => ({
  canEnhanceFormAction: () => true,
  describeClientActionError: (err: { message?: string }) =>
    err.message ?? "ERROR",
  runClientFormAction: (...args: unknown[]) => runClientFormActionMock(...args),
}))

vi.mock("@/components/admin/deferred-article-editor", () => {
  const StubEditor = ({
    value,
    onChange,
    ariaLabel = "正文编辑",
  }: {
    value: string
    onChange: (next: string) => void
    ariaLabel?: string
  }) => (
    <textarea
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  )
  return {
    DeferredRichEditor: StubEditor,
    DeferredSourceEditor: StubEditor,
  }
})

import { AdminArticleEditorForm } from "@/components/admin/admin-article-editor-form"
import {
  getEditorDraftStorageKey,
  writeLocalArticleDraft,
} from "@/lib/article-editor-autosave"

const baseValues = {
  slug: "My-Post",
  title: "Original Title",
  desc: "Original Desc",
  category: "Tech",
  tags: "astro",
  cover: "",
  publishedAt: "2026-12-30",
  content: "Original body",
}

describe("AdminArticleEditorForm autosave & recovery safety", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
    runClientFormActionMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("does not overwrite a pending recovered draft when editing another field before resolving the banner", () => {
    const key = getEditorDraftStorageKey("edit", baseValues.slug)
    writeLocalArticleDraft(
      key,
      { ...baseValues, content: "Recovered unsaved body" },
      baseValues
    )

    render(
      <AdminArticleEditorForm
        mode="edit"
        action="/forms?_action=updateArticleAction"
        statusLabel="草稿"
        values={baseValues}
      />
    )

    expect(screen.getByText(/发现未提交的本地暂存草稿/)).toBeTruthy()

    const titleInput = screen.getByLabelText("标题") as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: "Edited Title Only" } })

    act(() => {
      vi.advanceTimersByTime(1200)
    })

    const raw = window.localStorage.getItem(key)
    expect(raw).not.toBeNull()
    const parsed = JSON.parse(raw!)
    expect(parsed.values.content).toBe("Recovered unsaved body")
    expect(screen.getByText(/发现未提交的本地暂存草稿/)).toBeTruthy()
  })

  it("preserves edits made while a save request is in-flight instead of clearing draft and navigating", async () => {
    let resolveRpc!: (value: { data: { redirectTo: string } }) => void
    runClientFormActionMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve
        })
    )

    const key = getEditorDraftStorageKey("edit", baseValues.slug)
    render(
      <AdminArticleEditorForm
        mode="edit"
        action="/forms?_action=updateArticleAction"
        statusLabel="草稿"
        values={baseValues}
      />
    )

    const titleInput = screen.getByLabelText("标题") as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: "First Edit" } })

    const form = titleInput.closest("form")!
    fireEvent.submit(form)

    // User keeps typing while RPC is still in-flight
    fireEvent.change(titleInput, { target: { value: "Second Edit In Flight" } })

    await act(async () => {
      resolveRpc({
        data: { redirectTo: "/admin/articles/My-Post/edit?saved=1" },
      })
      await Promise.resolve()
    })

    // Draft is preserved in localStorage and editor shows in-flight notice
    const raw = window.localStorage.getItem(key)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).values.title).toBe("Second Edit In Flight")
    expect(screen.getByText(/你在保存期间继续修改的内容已保留/)).toBeTruthy()
  })

  it("mounts safely when accessing window.localStorage throws SecurityError", () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage")
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError")
      },
    })

    try {
      expect(() =>
        render(
          <AdminArticleEditorForm
            mode="edit"
            action="/forms?_action=updateArticleAction"
            statusLabel="草稿"
            values={baseValues}
          />
        )
      ).not.toThrow()
      expect(screen.getByLabelText("标题")).toBeTruthy()
    } finally {
      if (descriptor) {
        Object.defineProperty(window, "localStorage", descriptor)
      }
    }
  })
})
