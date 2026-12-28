// @vitest-environment jsdom

import * as React from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  runClientFormAction: vi.fn(),
  canEnhanceFormAction: vi.fn(() => true),
}))

vi.mock("@/lib/client-form-actions", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/lib/client-form-actions")>()
  return {
    ...original,
    runClientFormAction: mocks.runClientFormAction,
    canEnhanceFormAction: mocks.canEnhanceFormAction,
  }
})

import {
  EnhancedActionForm,
  EnhancedSubmitButton,
} from "./enhanced-action-form"

function renderForm(
  props: Partial<React.ComponentProps<typeof EnhancedActionForm>> = {}
) {
  const navigate = vi.fn()
  const view = render(
    <EnhancedActionForm
      action="/forms?_action=updateProfileAction"
      navigate={navigate}
      {...props}
    >
      <input type="hidden" name="accountRole" value="USER" />
      <label htmlFor="test-email">邮箱</label>
      <input id="test-email" name="email" defaultValue="user@example.test" />
      <label htmlFor="test-pw">原密码</label>
      <input
        id="test-pw"
        name="currentPassword"
        type="password"
        defaultValue=""
      />
      <EnhancedSubmitButton type="submit" name="intent" value="draft">
        保存草稿
      </EnhancedSubmitButton>
      <EnhancedSubmitButton type="submit" name="intent" value="publish">
        发布
      </EnhancedSubmitButton>
    </EnhancedActionForm>
  )
  return { ...view, navigate }
}

function submitWithSubmitter(form: HTMLFormElement, submitter: HTMLElement) {
  const evt = new window.SubmitEvent("submit", {
    bubbles: true,
    cancelable: true,
    submitter,
  })
  fireEvent(form, evt)
  return evt
}

describe("EnhancedActionForm", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.canEnhanceFormAction.mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
  })

  it("keeps string action and data-astro-reload for native fallback while preventing default when enhanced", () => {
    mocks.runClientFormAction.mockResolvedValue({ data: { redirectTo: "/" } })
    renderForm()
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    expect(form.getAttribute("action")).toBe(
      "/forms?_action=updateProfileAction"
    )
    expect(form.getAttribute("method")).toBe("post")
    expect(form.hasAttribute("data-astro-reload")).toBe(true)

    const submitBtn = screen.getByRole("button", { name: "发布" })
    const evt = submitWithSubmitter(form, submitBtn)
    expect(evt.defaultPrevented).toBe(true)
  })

  it("passes submitter intent into FormData and navigates to redirectTo on success", async () => {
    mocks.runClientFormAction.mockResolvedValue({
      data: { redirectTo: "/admin/articles/demo/edit?saved=1" },
    })
    const { navigate } = renderForm({
      action: "/forms?_action=updateArticleAction",
    })
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    const draftBtn = screen.getByRole("button", { name: "保存草稿" })
    submitWithSubmitter(form, draftBtn)

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith("/admin/articles/demo/edit?saved=1")
    )
    const [, sentFormData] = mocks.runClientFormAction.mock.calls[0] as [
      string,
      FormData,
    ]
    expect(mocks.runClientFormAction.mock.calls[0][0]).toBe(
      "/forms?_action=updateArticleAction"
    )
    expect(sentFormData.get("intent")).toBe("draft")
    expect(sentFormData.get("email")).toBe("user@example.test")
  })

  it("prevents double submission while pending", async () => {
    let resolveFirst!: (value: unknown) => void
    mocks.runClientFormAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    renderForm()
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    const publishBtn = screen.getByRole("button", {
      name: "发布",
    }) as HTMLButtonElement

    submitWithSubmitter(form, publishBtn)
    expect(publishBtn.disabled).toBe(true)
    // Simulate a second programmatic submit event during pending
    const second = submitWithSubmitter(form, publishBtn)
    expect(second.defaultPrevented).toBe(true)
    expect(mocks.runClientFormAction).toHaveBeenCalledTimes(1)

    resolveFirst({ data: { redirectTo: "/" } })
  })

  it("shows mapped business error on failure and preserves user input", async () => {
    mocks.runClientFormAction.mockResolvedValue({
      data: undefined,
      error: {
        code: "CONFLICT",
        status: 409,
        message: "VERSION_CONFLICT",
      },
    })
    const { navigate } = renderForm()
    const emailInput = screen.getByLabelText("邮箱") as HTMLInputElement
    fireEvent.change(emailInput, { target: { value: "typed@example.test" } })
    const form = emailInput.closest("form") as HTMLFormElement
    submitWithSubmitter(form, screen.getByRole("button", { name: "保存草稿" }))

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("修改")
    })
    expect(emailInput.value).toBe("typed@example.test")
    expect(navigate).not.toHaveBeenCalled()
    expect(
      (screen.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement)
        .disabled
    ).toBe(false)
  })

  it("never displays raw server error messages", async () => {
    mocks.runClientFormAction.mockResolvedValue({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        message: "Prisma P2002 database internal db-cluster.svc",
      },
    })
    renderForm()
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    submitWithSubmitter(form, screen.getByRole("button", { name: "发布" }))
    await waitFor(() => {
      const alert = screen.getByRole("alert").textContent ?? ""
      expect(alert).not.toContain("Prisma")
      expect(alert).not.toContain("db-cluster.svc")
      expect(alert.length).toBeGreaterThan(4)
    })
  })

  it("handles network failure without losing form values", async () => {
    mocks.runClientFormAction.mockRejectedValue(new TypeError("fetch failed"))
    renderForm()
    const emailInput = screen.getByLabelText("邮箱") as HTMLInputElement
    fireEvent.change(emailInput, { target: { value: "keep@example.test" } })
    const form = emailInput.closest("form") as HTMLFormElement
    submitWithSubmitter(form, screen.getByRole("button", { name: "发布" }))
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("网络")
    })
    expect(emailInput.value).toBe("keep@example.test")
  })

  it("runs client validate hook before invoking RPC", async () => {
    const validate = vi.fn(() => "请填写图片 alt")
    renderForm({ validate })
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    submitWithSubmitter(form, screen.getByRole("button", { name: "发布" }))
    expect(validate).toHaveBeenCalledTimes(1)
    expect(mocks.runClientFormAction).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toBe("请填写图片 alt")
  })

  it("falls back to native submission when action is not in client allowlist", () => {
    mocks.canEnhanceFormAction.mockReturnValue(false)
    renderForm({ action: "/forms?_action=logoutAction" })
    const form = screen
      .getByLabelText("邮箱")
      .closest("form") as HTMLFormElement
    const evt = submitWithSubmitter(
      form,
      screen.getByRole("button", { name: "发布" })
    )
    expect(evt.defaultPrevented).toBe(false)
    expect(mocks.runClientFormAction).not.toHaveBeenCalled()
  })
})
