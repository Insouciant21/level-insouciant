import { describe, expect, it } from "vitest"

import {
  canonicalizeReferenceUrl,
  extractFallbackImageReferences,
  extractImageReferences,
  hasMissingImageAlt,
  mayContainImageSyntax,
  removeImageReferences,
} from "@/lib/media/references"

function countImageReference(source: string, publicUrl: string): number {
  const targetCanonical = canonicalizeReferenceUrl(publicUrl)
  return extractImageReferences(source).reduce(
    (count, reference) =>
      canonicalizeReferenceUrl(reference.url) === targetCanonical
        ? count + reference.count
        : count,
    0
  )
}

const firstImageUrl = "https://cdn.example.com/images/first.png"
const secondImageUrl = "https://cdn.example.com/images/second.png"

describe("MDX image references", () => {
  it("extracts image nodes while ignoring links and code blocks", () => {
    const source = [
      "Intro",
      "",
      `![First](${firstImageUrl} "title")`,
      "",
      `Inline ![First again](${firstImageUrl}) text`,
      "",
      `[ordinary link](${firstImageUrl})`,
      "",
      "```md",
      `![Code](${firstImageUrl})`,
      "```",
      "",
      `![Second](${secondImageUrl})`,
    ].join("\n")

    expect(extractImageReferences(source)).toEqual([
      { url: firstImageUrl, count: 2 },
      { url: secondImageUrl, count: 1 },
    ])
  })

  it("canonicalizes HTTP(S) URLs consistently (scheme/host casing, default ports, dot segments, query/hash)", () => {
    expect(
      canonicalizeReferenceUrl("HTTPS://CDN.Example.COM:443/images/./first.png?v=1#top")
    ).toBe(firstImageUrl)
    expect(
      canonicalizeReferenceUrl("http://CDN.Example.COM:80/a/../images/CaseSensitive.PNG/")
    ).toBe("http://cdn.example.com/images/CaseSensitive.PNG")
    expect(
      countImageReference(`![First](${firstImageUrl}/)`, `${firstImageUrl}/`)
    ).toBe(1)
  })

  it("detects image nodes that still need alt text", () => {
    expect(hasMissingImageAlt(`![](${firstImageUrl})`)).toBe(true)
    expect(
      hasMissingImageAlt(`![A useful description](${firstImageUrl})`)
    ).toBe(false)
    expect(hasMissingImageAlt("```md\n![](" + firstImageUrl + ")\n```")).toBe(
      false
    )
  })

  it("removes standalone and inline image references without stringifying MDX", () => {
    const source = [
      "before",
      "",
      `![First](${firstImageUrl})`,
      "",
      `Keep this paragraph ![inline](${firstImageUrl}) and its text.`,
      "",
      `![Second](${secondImageUrl})`,
      "",
      "```md",
      `![Code](${firstImageUrl})`,
      "```",
      "",
      "after",
    ].join("\n")

    const result = removeImageReferences(source, firstImageUrl)

    expect(result.removed).toBe(2)
    expect(result.source).toContain("before")
    expect(result.source).toContain("Keep this paragraph  and its text.")
    expect(result.source).toContain(`![Second](${secondImageUrl})`)
    expect(result.source).toContain(`![Code](${firstImageUrl})`)
    expect(result.source).toContain("after")
    expect(result.source).not.toContain(`![First](${firstImageUrl})`)
  })

  it("removes images inside blockquotes and lists without breaking subsequent blocks", () => {
    const blockquoteThenDiv = [
      `> ![photo](${firstImageUrl})`,
      "",
      "<div>",
      "",
      "Paragraph",
      "",
      "</div>",
    ].join("\n")
    const removedQuote = removeImageReferences(blockquoteThenDiv, firstImageUrl)
    expect(removedQuote.removed).toBe(1)
    expect(removedQuote.source).toContain("\n\n<div>")
    expect(() => extractImageReferences(removedQuote.source)).not.toThrow()

    const listThenFence = [
      `- ![photo](${firstImageUrl})`,
      "",
      "```ts",
      "const x = 1",
      "```",
      "",
      "After paragraph",
    ].join("\n")
    const removedList = removeImageReferences(listThenFence, firstImageUrl)
    expect(removedList.removed).toBe(1)
    expect(removedList.source).toContain("\n\n```ts")
    expect(() => extractImageReferences(removedList.source)).not.toThrow()
  })

  it("reports parse failures separately for scanning and rewriting", () => {
    const invalidMdx = "<Broken"

    expect(() => extractImageReferences(invalidMdx)).toThrow(
      "MEDIA_REFERENCE_PARSE_FAILED"
    )
    expect(() => removeImageReferences(invalidMdx, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )
  })

  it("extracts and removes literal JSX <img>, <MdxBodyImage>, <source srcSet>, and reference-style Markdown images", () => {
    const source = [
      "Intro",
      "",
      `![RefImg][pic-1]`,
      "",
      `<img src="${firstImageUrl}?v=2" alt="jsx img" />`,
      "",
      `<MdxBodyImage src="${secondImageUrl}" alt="mdx body img" />`,
      "",
      `[pic-1]: ${firstImageUrl}`,
    ].join("\n")

    expect(mayContainImageSyntax(source)).toBe(true)
    expect(extractImageReferences(source)).toEqual([
      { url: firstImageUrl, count: 1 },
      { url: `${firstImageUrl}?v=2`, count: 1 },
      { url: secondImageUrl, count: 1 },
    ])
    expect(countImageReference(source, firstImageUrl)).toBe(2)

    const removed = removeImageReferences(source, firstImageUrl)
    expect(removed.removed).toBe(2)
    expect(removed.source).not.toContain("![RefImg][pic-1]")
    expect(removed.source).not.toContain(`<img src="${firstImageUrl}?v=2"`)
    expect(removed.source).toContain(secondImageUrl)
  })

  it("protects multi-source responsive <img> and <picture> elements from partial deletion", () => {
    const responsiveImg = `<img src="${secondImageUrl}" srcSet="${firstImageUrl} 2x" />`
    expect(
      extractImageReferences(responsiveImg)
        .map((r) => r.url)
        .sort()
    ).toEqual([firstImageUrl, secondImageUrl])
    expect(() => removeImageReferences(responsiveImg, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    const pictureEl = [
      "<picture>",
      `  <source srcSet="${firstImageUrl} 1x" type="image/webp" />`,
      `  <img src="${secondImageUrl}" alt="fallback" />`,
      "</picture>",
    ].join("\n")
    expect(
      extractImageReferences(pictureEl)
        .map((r) => r.url)
        .sort()
    ).toEqual([firstImageUrl, secondImageUrl])
    expect(() => removeImageReferences(pictureEl, secondImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )
    expect(() => removeImageReferences(pictureEl, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    const pictureWithDynamicSource = [
      "<picture>",
      `  <source srcSet={"${firstImageUrl}"} />`,
      `  <img src="${secondImageUrl}" alt="fallback" />`,
      "</picture>",
    ].join("\n")
    expect(() =>
      removeImageReferences(pictureWithDynamicSource, secondImageUrl)
    ).toThrow("MEDIA_REFERENCE_REWRITE_FAILED")
  })

  it("preserves GFM table column alignment and surrounding block boundaries when removing images", () => {
    const borderlessTable = [
      "名称 | 数量 | 备注",
      "--- | --- | ---",
      `![图](${firstImageUrl}) | 2 | 新品`,
    ].join("\n")
    const removedTable = removeImageReferences(borderlessTable, firstImageUrl)
    expect(removedTable.removed).toBe(1)
    expect(removedTable.source).toContain("| | 2 | 新品")
    expect(countImageReference(removedTable.source, firstImageUrl)).toBe(0)

    const beforeThematicBreak = [
      "前文",
      `<img src="${firstImageUrl}" />`,
      "",
      "---",
      "",
      "后文",
    ].join("\n")
    const removedHr = removeImageReferences(beforeThematicBreak, firstImageUrl)
    expect(removedHr.removed).toBe(1)
    expect(removedHr.source).toBe("前文\n\n---\n\n后文")

    const separatedLists = [
      "1. A",
      "",
      `![图](${firstImageUrl})`,
      "",
      "1. B",
    ].join("\n")
    expect(() => removeImageReferences(separatedLists, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    // Removing an inline image between `!` and `[label](url)` would turn an
    // ordinary link into a brand-new image node (including inside footnotes);
    // reject rewrite instead!
    const bangBeforeLink = `Done!<img src="${firstImageUrl}" />[查看原图](${secondImageUrl})`
    expect(() => removeImageReferences(bangBeforeLink, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    const footnoteBangBeforeLink = [
      "Body[^1]",
      "",
      `[^1]: Done!<img src="${firstImageUrl}" />[查看原图](${secondImageUrl})`,
    ].join("\n")
    expect(() =>
      removeImageReferences(footnoteBangBeforeLink, firstImageUrl)
    ).toThrow("MEDIA_REFERENCE_REWRITE_FAILED")

    // Removing one of two space-separated Markdown images succeeds cleanly
    const twoInlineImages = `![First](${firstImageUrl}) ![Second](${secondImageUrl})`
    const removeFirst = removeImageReferences(twoInlineImages, firstImageUrl)
    expect(removeFirst.removed).toBe(1)
    expect(countImageReference(removeFirst.source, firstImageUrl)).toBe(0)
    expect(countImageReference(removeFirst.source, secondImageUrl)).toBe(1)

    const removeSecond = removeImageReferences(twoInlineImages, secondImageUrl)
    expect(removeSecond.removed).toBe(1)
    expect(countImageReference(removeSecond.source, firstImageUrl)).toBe(1)
    expect(countImageReference(removeSecond.source, secondImageUrl)).toBe(0)
  })

  it("extractFallbackImageReferences parses non-self-closing HTML <img>, Markdown images, and reference definitions while skipping fenced code", () => {
    const source = [
      `<img src="${firstImageUrl}" alt="non-self-closing">`,
      "",
      "```md",
      "![IgnoredInFence](https://cdn.example.com/in-fence.png)",
      "````",
      "",
      "> ~~~",
      "> ![IgnoredInBlockquoteFence](https://cdn.example.com/in-quote-fence.png)",
      "> ~~~",
      "",
      `![AfterLongFence](${secondImageUrl})`,
      "",
      "![RefAlt][hero-id]",
      "![Spaced][spaced-id]",
      "",
      "[hero-id]: https://cdn.example.com/images/hero.png",
      "[spaced-id]: <https://cdn.example.com/images/a b.png>",
    ].join("\n")

    const fallbackSorted = [...extractFallbackImageReferences(source)].sort(
      (a, b) => a.url.localeCompare(b.url)
    )
    expect(fallbackSorted).toEqual(
      [
        { url: firstImageUrl, count: 1 },
        { url: secondImageUrl, count: 1 },
        { url: "https://cdn.example.com/images/hero.png", count: 1 },
        { url: "https://cdn.example.com/images/a b.png", count: 1 },
      ].sort((a, b) => a.url.localeCompare(b.url))
    )
  })
})
