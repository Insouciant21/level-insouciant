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

  it("keeps an unresolved recovered draft intact when the user manually saves without dismissing the banner", async () => {
    runClientFormActionMock.mockResolvedValue({
      data: { redirectTo: "/admin/articles/My-Post/edit?saved=1" },
    })

    const key = getEditorDraftStorageKey("edit", baseValues.slug)
    writeLocalArticleDraft(
      key,
      { ...baseValues, content: "Unresolved recovered body" },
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

    const form = screen.getByLabelText("标题").closest("form")!
    await act(async () => {
      fireEvent.submit(form)
      await Promise.resolve()
    })

    const raw = window.localStorage.getItem(key)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).values.content).toBe("Unresolved recovered body")
  })

  it("transitions to edit mode and uses updateArticleAction when create-mode draft migration fails", async () => {
    let resolveRpc!: (value: { data: { redirectTo: string } }) => void
    runClientFormActionMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRpc = resolve
          })
      )
      .mockResolvedValueOnce({
        data: { redirectTo: "/admin/articles/new-slug/edit?saved=1" },
      })

    const createKey = getEditorDraftStorageKey("create", "")
    writeLocalArticleDraft(
      createKey,
      { ...baseValues, slug: "new-slug", title: "Initial Create" },
      { ...baseValues, slug: "" }
    )

    render(
      <AdminArticleEditorForm
        mode="create"
        action="/forms?_action=createArticleAction"
        statusLabel="新建"
        values={{ ...baseValues, slug: "" }}
      />
    )

    // Dismiss banner first so autosave is active
    fireEvent.click(screen.getByRole("button", { name: "丢弃" }))

    const titleInput = screen.getByLabelText("标题") as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: "Submitted Create" } })

    const form = titleInput.closest("form")!
    fireEvent.submit(form)

    // Edit while in-flight, and simulate localStorage quota failure during migration
    fireEvent.change(titleInput, { target: { value: "Post-Submit Create Edit" } })
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError")
      })

    try {
      await act(async () => {
        resolveRpc({
          data: { redirectTo: "/admin/articles/new-slug/edit?created=1" },
        })
        await Promise.resolve()
      })

      expect(screen.getByText(/文章已创建并切换为编辑模式/)).toBeTruthy()
      expect(titleInput.value).toBe("Post-Submit Create Edit")
      expect((screen.getByLabelText("Slug") as HTMLInputElement).value).toBe(
        "new-slug"
      )

      // Next Ctrl+S must call updateArticleAction (not createArticleAction)
      await act(async () => {
        fireEvent.keyDown(window, { key: "s", ctrlKey: true })
        await Promise.resolve()
      })

      expect(runClientFormActionMock).toHaveBeenCalledTimes(2)
      expect(runClientFormActionMock.mock.calls[1][0]).toBe(
        "/forms?_action=updateArticleAction"
      )
      const secondFormData = runClientFormActionMock.mock.calls[1][1] as FormData
      expect(secondFormData.get("slug")).toBe("new-slug")
      expect(secondFormData.get("title")).toBe("Post-Submit Create Edit")
    } finally {
      setItemSpy.mockRestore()
    }
  })

  it("updates Ctrl+S default intent and dirty baseline after saving a published article as draft during in-flight edits", async () => {
    let resolveFirstRpc!: (value: { data: { redirectTo: string } }) => void
    runClientFormActionMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRpc = resolve
          })
      )
      .mockResolvedValueOnce({
        data: { redirectTo: "/admin/articles/My-Post/edit?saved=1" },
      })

    const key = getEditorDraftStorageKey("edit", baseValues.slug)
    render(
      <AdminArticleEditorForm
        mode="edit"
        action="/forms?_action=updateArticleAction"
        defaultIntent="publish"
        statusLabel="已发布"
        values={baseValues}
      />
    )

    const titleInput = screen.getByLabelText("标题") as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: "Drafted Title" } })

    // Submit via the "保存草稿" button (intent="draft")
    const draftButton = screen.getByRole("button", { name: "保存草稿" })
    fireEvent.click(draftButton)

    // Keep editing during flight
    fireEvent.change(titleInput, { target: { value: "Edited While Saving" } })

    await act(async () => {
      resolveFirstRpc({
        data: { redirectTo: "/admin/articles/My-Post/edit?saved=1" },
      })
      await Promise.resolve()
    })

    // Status badge updates immediately from "已发布" to "草稿"
    expect(screen.queryByText("已发布")).toBeNull()
    expect(screen.getByText("草稿")).toBeTruthy()

    // Reverting back to the pre-save title ("Original Title") is still dirty vs
    // the newly committed server baseline ("Drafted Title"), so localStorage is NOT cleared.
    fireEvent.change(titleInput, { target: { value: baseValues.title } })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    const rawAfterRevert = window.localStorage.getItem(key)
    expect(rawAfterRevert).not.toBeNull()
    expect(JSON.parse(rawAfterRevert!).values.title).toBe(baseValues.title)

    // Pressing Ctrl+S must now submit intent="draft", NOT re-publish!
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true })
      await Promise.resolve()
    })

    expect(runClientFormActionMock).toHaveBeenCalledTimes(2)
    const secondFormData = runClientFormActionMock.mock.calls[1][1] as FormData
    expect(secondFormData.get("intent")).toBe("draft")
  })

  it("hides stale create-mode recovery banner on create->edit transition without deleting the older new-draft entry", async () => {
    let resolveCreateRpc!: (value: { data: { redirectTo: string } }) => void
    runClientFormActionMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCreateRpc = resolve
          })
      )
      .mockResolvedValueOnce({
        data: { redirectTo: "/admin/articles/My-Post/edit?saved=1" },
      })

    const createKey = getEditorDraftStorageKey("create", "")
    writeLocalArticleDraft(
      createKey,
      { ...baseValues, slug: "older-post", title: "Older Unfinished Draft" },
      { ...baseValues, slug: "" }
    )

    render(
      <AdminArticleEditorForm
        mode="create"
        action="/forms?_action=createArticleAction"
        statusLabel="新建"
        values={{ ...baseValues, slug: "" }}
      />
    )

    // Leave recovery banner unresolved, fill in a new article and submit
    expect(screen.getByText(/发现未提交的本地暂存草稿/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText("Slug"), {
      target: { value: "My-Post" },
    })
    fireEvent.change(screen.getByLabelText("标题"), {
      target: { value: "New Article" },
    })
    fireEvent.submit(screen.getByLabelText("标题").closest("form")!)

    // Keep editing while create request is in-flight
    fireEvent.change(screen.getByLabelText("标题"), {
      target: { value: "New Article Edited In Flight" },
    })

    await act(async () => {
      resolveCreateRpc({
        data: { redirectTo: "/admin/articles/My-Post/edit?created=1" },
      })
      await Promise.resolve()
    })

    // Create-scoped recovery banner is dismissed so it cannot clobber My-Post's slug,
    // while the older new-draft entry remains untouched in localStorage for future /new visits.
    expect(screen.queryByText(/发现未提交的本地暂存草稿/)).toBeNull()
    const preservedCreateDraft = window.localStorage.getItem(createKey)
    expect(preservedCreateDraft).not.toBeNull()
    expect(JSON.parse(preservedCreateDraft!).values.slug).toBe("older-post")

    // Saving again updates My-Post and STILL preserves the untouched older create draft
    await act(async () => {
      fireEvent.keyDown(window, { key: "s", ctrlKey: true })
      await Promise.resolve()
    })
    expect(runClientFormActionMock).toHaveBeenCalledTimes(2)
    expect(runClientFormActionMock.mock.calls[1][0]).toBe(
      "/forms?_action=updateArticleAction"
    )
    expect(
      (runClientFormActionMock.mock.calls[1][1] as FormData).get("slug")
    ).toBe("My-Post")
    expect(window.localStorage.getItem(createKey)).not.toBeNull()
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
