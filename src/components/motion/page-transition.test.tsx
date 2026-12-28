import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import {
  MotionReveal,
  MotionStagger,
  MotionStaggerItem,
} from "./page-transition"

const variants = [
  "fade",
  "fadeUp",
  "left",
  "right",
  "scale",
  "panel",
  "terminal",
  "wipe",
] as const

describe("CSS entrance motion primitives", () => {
  it("renders every MotionReveal variant visible in SSR without opacity:0 inline styles", () => {
    for (const variant of variants) {
      const html = renderToStaticMarkup(
        <MotionReveal variant={variant}>
          <span>visible content</span>
        </MotionReveal>
      )
      expect(html).toContain("visible content")
      expect(html).toContain("entry-reveal")
      expect(html).not.toContain("opacity:0")
      expect(html).not.toContain("opacity: 0")
      expect(html).not.toContain("<script")
    }
  })

  it("renders stagger groups and items without inline opacity", () => {
    const html = renderToStaticMarkup(
      <MotionStagger>
        <MotionStaggerItem>one</MotionStaggerItem>
        <MotionStaggerItem>two</MotionStaggerItem>
      </MotionStagger>
    )
    expect(html).toContain("entry-stagger")
    expect(html).toContain("one")
    expect(html).toContain("two")
    expect(html).not.toContain("opacity:0")
  })

  it("keeps entrance keyframes scoped to prefers-reduced-motion: no-preference and free of backwards fill", () => {
    const css = readFileSync("src/styles/globals.css", "utf8")
    const mediaStart = css.indexOf("@media (prefers-reduced-motion: no-preference)")
    expect(mediaStart).toBeGreaterThan(-1)
    const block = css.slice(mediaStart)
    expect(block).toContain(".entry-reveal")
    expect(block).toContain("animation-fill-mode: none")
    expect(block).not.toContain("opacity: 0;")
    expect(block).not.toContain("opacity:0")
  })
})
