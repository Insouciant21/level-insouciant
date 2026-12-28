import { ActionError } from "astro:actions"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  saveSiteConfig: vi.fn(),
}))

vi.mock("@/lib/auth", () => ({
  getCurrentUser: mocks.getCurrentUser,
}))

vi.mock("@/lib/site-config", () => ({
  saveSiteConfig: mocks.saveSiteConfig,
}))

import { defaultSiteConfig, type SiteConfigData } from "@/lib/site"
import {
  parseSiteSettingsFormData,
  updateSiteSettingsAction,
} from "@/server/actions/admin-settings-actions"

const siteSettingsData = Object.fromEntries(
  Object.entries(defaultSiteConfig).filter(
    ([key]) => !["language", "locale", "nav", "socials"].includes(key)
  )
) as SiteConfigData

function createSettingsForm(value: unknown) {
  const formData = new FormData()
  formData.set("settings", JSON.stringify(value))
  return formData
}

describe("admin site settings actions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getCurrentUser.mockResolvedValue({ id: "admin-1", role: "ADMIN" })
    mocks.saveSiteConfig.mockResolvedValue(undefined)
  })

  it("parses the JSON settings form field into site config data", () => {
    expect(
      parseSiteSettingsFormData(createSettingsForm(defaultSiteConfig))
    ).toEqual(siteSettingsData)
  })

  it("throws INVALID_SITE_SETTINGS ActionError for malformed JSON", async () => {
    const formData = new FormData()
    formData.set("settings", "{")

    await expect(updateSiteSettingsAction(formData)).rejects.toMatchObject({
      code: "UNPROCESSABLE_CONTENT",
      message: "INVALID_SITE_SETTINGS",
    })
    expect(mocks.saveSiteConfig).not.toHaveBeenCalled()
  })

  it("throws INVALID_SITE_SETTINGS ActionError for schema failures", async () => {
    await expect(
      updateSiteSettingsAction(createSettingsForm({ name: "" }))
    ).rejects.toBeInstanceOf(ActionError)
    await expect(
      updateSiteSettingsAction(createSettingsForm({ name: "" }))
    ).rejects.toMatchObject({ message: "INVALID_SITE_SETTINGS" })
    expect(mocks.saveSiteConfig).not.toHaveBeenCalled()
  })

  it("rejects unauthenticated requests with UNAUTHORIZED without saving", async () => {
    mocks.getCurrentUser.mockResolvedValue(null)

    await expect(
      updateSiteSettingsAction(createSettingsForm(defaultSiteConfig))
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "UNAUTHORIZED" })
    expect(mocks.saveSiteConfig).not.toHaveBeenCalled()
  })

  it("rejects non-admin users with FORBIDDEN without saving", async () => {
    mocks.getCurrentUser.mockResolvedValue({ id: "user-1", role: "USER" })

    await expect(
      updateSiteSettingsAction(createSettingsForm(defaultSiteConfig))
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" })
    expect(mocks.saveSiteConfig).not.toHaveBeenCalled()
  })

  it("saves and returns the PRG target on success", async () => {
    await expect(
      updateSiteSettingsAction(createSettingsForm(defaultSiteConfig))
    ).resolves.toEqual({
      redirectTo: "/admin/settings?notice=site-settings-saved",
    })

    expect(mocks.saveSiteConfig).toHaveBeenCalledWith(siteSettingsData)
  })

  it("preserves known storage error keys", async () => {
    mocks.saveSiteConfig.mockRejectedValue(new Error("DATABASE_NOT_CONFIGURED"))

    await expect(
      updateSiteSettingsAction(createSettingsForm(defaultSiteConfig))
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "DATABASE_NOT_CONFIGURED",
    })
  })

  it("maps unknown storage failures to the stable save error key", async () => {
    mocks.saveSiteConfig.mockRejectedValue(new Error("database unavailable"))

    await expect(
      updateSiteSettingsAction(createSettingsForm(defaultSiteConfig))
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "SITE_SETTINGS_SAVE_FAILED",
    })
  })
})
