import { describe, expect, it, vi } from "vitest"
import { measure } from "@/server/performance"
import { renderMdx } from "./content-prose"
import { extractTableOfContents } from "@/lib/toc"

vi.mock("@/server/performance", { spy: true })

describe("server MDX rendering", () => {
  it("renders GFM tables and strike-through as HTML", async () => {
    const html = await renderMdx(
      "~~deprecated~~\n\n| 天气 | 效果 |\n| --- | --- |\n| 烈日 | 炎热 |"
    )
    expect(html).toContain("<del>deprecated</del>")
    expect(html).toContain("<table>")
    expect(html).toContain("<td>炎热</td>")
  })
  it("retains heading IDs, math, highlighted code and a copy payload", async () => {
    const source =
      "## 重复\n\n## 重复\n\n## 公式 $x^2$\n\n$x^2$\n\n```js\nconst value = 1\n```"
    const html = await renderMdx(source)
    for (const item of extractTableOfContents(source))
      expect(html).toContain(`id="${item.id}"`)
    expect(html).toContain("katex")
    expect(html).toContain('data-copy-code="const value = 1"')
    expect(html).toContain('data-language="js"')
  })
  it("resets heading state when reusing compiled content", async () => {
    expect(await renderMdx("## 同名\n\n## 同名")).toBe(
      await renderMdx("## 同名\n\n## 同名")
    )
  })
})

describe("MDX render work", () => {
  it("measures one render per concurrent source and skips warm hits", async () => {
    const source = "## concurrent render"
    vi.mocked(measure).mockClear()
    const [first, second, other] = await Promise.all([
      renderMdx(source),
      renderMdx(source),
      renderMdx("## independent render"),
    ])
    expect(first).toBe(second)
    expect(first).not.toBe(other)
    expect(await renderMdx(source)).toBe(first)
    expect(vi.mocked(measure).mock.calls.map(([name]) => name)).toEqual([
      "mdx",
      "mdx",
    ])
  })

  it("shares failures and allows a fresh attempt", async () => {
    vi.mocked(measure).mockClear()
    const invalid = "<Bad"
    const results = await Promise.allSettled([
      renderMdx(invalid),
      renderMdx(invalid),
    ])
    expect(results.map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ])
    expect(measure).toHaveBeenCalledTimes(1)
    await expect(renderMdx(invalid)).rejects.toThrow()
    expect(measure).toHaveBeenCalledTimes(2)
  })

  it("keeps the first image eligible and respects JSX overrides", async () => {
    const html = await renderMdx(
      [
        "![first](/first.jpg)",
        "![second](/second.jpg)",
        '<img src="/third.jpg" alt="third" width={240} />',
        '<img src="/fourth.jpg" alt="fourth" loading="eager" decoding="sync" />',
        '<img src="/fifth.jpg" alt="fifth" {...{ loading: "eager" }} />',
        '<img src="/priority.jpg" alt="priority" fetchPriority="high" />',
      ].join("\n\n")
    )
    const images = html.match(/<img\b[^>]*>/g) ?? []
    expect(images).toHaveLength(6)
    expect(images[0]).not.toContain('loading="lazy"')
    expect(images[1]).toContain('loading="lazy"')
    expect(images[2]).toContain('loading="lazy"')
    expect(images[2]).toContain('width="240"')
    expect(images[3]).toContain('loading="eager"')
    expect(images[3]).toContain('decoding="sync"')
    expect(images[4]).toContain('loading="eager"')
    expect(images[5]).not.toContain('loading="lazy"')
    const next = await renderMdx(
      '<img src="/a" alt="a" loading="lazy" />\n\n![b](/b)'
    )
    expect(next.match(/loading="lazy"/g)).toHaveLength(2)
  })
})
