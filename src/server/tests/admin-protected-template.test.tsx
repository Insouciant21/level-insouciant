// @vitest-environment jsdom

import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/components/motion/page-transition", () => ({
  MotionReveal: ({
    children,
    variant,
  }: {
    children: ReactNode
    variant?: string
  }) => (
    <div data-testid="admin-motion-reveal" data-variant={variant}>
      {children}
    </div>
  ),
}))

vi.mock("@/components/admin/admin-shell", () => ({
  AdminShell: ({ children }: { children: ReactNode }) => (
    <div data-testid="admin-shell">{children}</div>
  ),
}))

import AdminLayout from "@/components/providers/admin-layout"

describe("AdminLayout", () => {
  it("wraps protected content in the terminal page transition", () => {
    render(
      <AdminLayout
        location="/admin/dashboard"
        userName="Admin"
        siteIconUrl="/favicon.ico"
        siteName="Blog"
      >
        <p>Admin content</p>
      </AdminLayout>
    )

    expect(
      screen.getByTestId("admin-motion-reveal").getAttribute("data-variant")
    ).toBe("terminal")
    expect(screen.getByText("Admin content")).toBeTruthy()
  })
})
