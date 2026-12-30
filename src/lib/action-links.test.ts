import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import * as links from "./action-links"

describe("action-links", () => {
  it("exports string form URLs targeting /forms and keeps src/pages/forms.ts in sync", () => {
    const entries = Object.entries(links)
    expect(entries).toHaveLength(22)
    const formsSource = readFileSync(
      resolve(process.cwd(), "src/pages/forms.ts"),
      "utf8"
    )
    for (const [exportName, value] of entries) {
      expect(typeof value).toBe("string")
      expect(value).toBe(`/forms?_action=${exportName}`)
      expect(formsSource).toContain(`${exportName}: actions.${exportName}`)
    }
  })
})
