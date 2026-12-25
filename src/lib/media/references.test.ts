import { describe, expect, it } from "vitest"

import {
  countImageReference,
  decodeHtmlCharacterReferences,
  extractFallbackImageReferences,
  extractImageReferences,
  hasMissingImageAlt,
  removeImageReferences,
  stripExcludedCodeRanges,
} from "@/lib/media/references"

const firstImageUrl = "https://cdn.example.com/images/first.png"
const secondImageUrl = "https://cdn.example.com/images/second.png"

describe("MDX image references", () => {
  it("extracts image nodes while ignoring links and code blocks", () => {
    const source = [
      "Intro",
      "",
      `![First](${firstImageUrl} \"title\")`,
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

  it("counts a URL without treating a trailing slash as meaningful", () => {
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

  it("reports parse failures separately for scanning and rewriting", () => {
    const invalidMdx = "<Broken"

    expect(() => extractImageReferences(invalidMdx)).toThrow(
      "MEDIA_REFERENCE_PARSE_FAILED"
    )
    expect(() => removeImageReferences(invalidMdx, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )
  })

  it("extracts and removes JSX <img>, reference-style Markdown images, and query-param URLs", () => {
    const source = [
      "Intro",
      "",
      `![RefImg][pic-1]`,
      "",
      `<img src="${firstImageUrl}?v=2" alt="jsx img" />`,
      "",
      `Inline <img src="${secondImageUrl}" alt="inline jsx" /> text`,
      "",
      `[pic-1]: ${firstImageUrl}`,
    ].join("\n")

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

  it("extractFallbackImageReferences handles longer closing fences, blockquoted tilde fences, angle-bracket destinations with spaces, and reference-style images", () => {
    const source = [
      `<img src="${firstImageUrl}" alt="non-self-closing">`,
      "",
      "```md",
      `![IgnoredInFence](https://cdn.example.com/in-fence.png)`,
      `![IgnoredEncodedInFence](https:&#47;&#47;cdn.example.com/in-fence-encoded.png)`,
      "````",
      "",
      "> ~~~",
      "> ![IgnoredInBlockquoteFence](https://cdn.example.com/in-quote-fence.png)",
      "> ~~~",
      "",
      `![AfterLongFence](${secondImageUrl})`,
      "",
      `![RefAlt][hero-id]`,
      `![hero-id][]`,
      `![Spaced][spaced-id]`,
      "",
      `[hero-id]: https://cdn.example.com/images/hero.png`,
      `[spaced-id]: <https://cdn.example.com/images/a b.png>`,
      `[pre-def]: <https://cdn.example.com/images/pre node.png>`,
      "",
      "<div>",
      `![DraftInsideUnclosedDiv](https://cdn.example.com/images/in-div.png)`,
      `![photo](https://cdn.example.com/images/quoted.png "John's photo")`,
      `![alt [nested]](https://cdn.example.com/images/nested.png)`,
      `[p]: https://cdn.example.com/images/inside-def.png`,
      `![cross][ext-def]`,
      `![pre][pre-def]`,
      "",
      `![photo][p]`,
      "",
      `[ext-def]: https://cdn.example.com/images/cross-node.png`,
      "",
      "<div>",
      `![indented-ref][ind-pic]`,
      "",
      `    [ind-pic]: https:&#47;&#47;cdn.example.com/images/indented-def.png`,
      "",
      `    ![indented-md](https&#x3a;&#x2f;&#x2f;cdn.example.com/images/indented-md.png)`,
      "",
      `    <img src="https&colon;&sol;&sol;cdn.example.com/images/indented-jsx.png" />`,
      "",
      `    ![multiline-md](`,
      `  https:&#47;&#47;cdn.example.com/images/multiline-md.png`,
      `    )`,
      "",
      `    <img`,
      `  src="https:&#47;&#47;cdn.example.com/images/multiline-jsx.png"`,
      `    />`,
    ].join("\n")

    expect(extractFallbackImageReferences(source)).toEqual([
      { url: firstImageUrl, count: 1 },
      { url: secondImageUrl, count: 1 },
      { url: "https://cdn.example.com/images/hero.png", count: 2 },
      { url: "https://cdn.example.com/images/a b.png", count: 1 },
      { url: "https://cdn.example.com/images/in-div.png", count: 1 },
      { url: "https://cdn.example.com/images/quoted.png", count: 1 },
      { url: "https://cdn.example.com/images/nested.png", count: 1 },
      { url: "https://cdn.example.com/images/inside-def.png", count: 1 },
      { url: "https://cdn.example.com/images/indented-jsx.png", count: 1 },
      { url: "https://cdn.example.com/images/indented-def.png", count: 1 },
      { url: "https://cdn.example.com/images/indented-md.png", count: 1 },
      { url: "https://cdn.example.com/images/pre node.png", count: 1 },
      { url: "https://cdn.example.com/images/cross-node.png", count: 1 },
      { url: "https://cdn.example.com/images/multiline-jsx.png", count: 1 },
      { url: "https://cdn.example.com/images/multiline-md.png", count: 1 },
    ])

    const fencedOnlyDraft = [
      "<div>",
      "",
      "~~~md",
      "![demo](https:&#47;&#47;img.test/post/a.png)",
      "~~~",
      "",
      "> ~~~md",
      "> ![demo](https:&#47;&#47;img.test/post/a.png)",
      "> ~~~",
      "",
      "Inline `![demo](https:&#47;&#47;img.test/post/a.png)` sample",
    ].join("\n")
    expect(extractFallbackImageReferences(fencedOnlyDraft)).toEqual([])
    const stripped = stripExcludedCodeRanges(fencedOnlyDraft)
    expect(decodeHtmlCharacterReferences(stripped)).not.toContain(
      "https://img.test/post/a.png"
    )

    // Round 7 P1: fence immediately after `<div>` with internal blank line must
    // NOT misread closing `~~~` as an opening fence and swallow trailing real images!
    const divFenceThenRealImage = [
      "<div>",
      "~~~js",
      "function example() {",
      "",
      "  return true",
      "}",
      "~~~",
      "",
      "![real](https://img.test/post/real-after-fence.png)",
    ].join("\n")
    expect(extractFallbackImageReferences(divFenceThenRealImage)).toEqual([
      { url: "https://img.test/post/real-after-fence.png", count: 1 },
    ])

    // Reverse case: `<div>` immediately followed by fenced single-line encoded demo
    const divImmediateFenceDemo = [
      "<div>",
      "~~~md",
      "![demo](https:&#47;&#47;img.test/post/demo-only.png)",
      "~~~",
    ].join("\n")
    expect(extractFallbackImageReferences(divImmediateFenceDemo)).toEqual([])

    // Round 7 P2: blockquoted multi-line images/JSX/defs, escaped `\]` in alt,
    // and `<img alt="A > B"\n src=...>`
    const containerEdgeCases = [
      "<div>",
      "",
      ">     ![a](",
      ">   https:&#47;&#47;img.test/post/quote-md.png",
      ">     )",
      "",
      ">     <img",
      '>   src="https:&#47;&#47;img.test/post/quote-jsx.png"',
      ">     />",
      "",
      "> ![a][qpic]",
      ">",
      ">     [qpic]:",
      ">   https:&#47;&#47;img.test/post/quote-def.png",
      "",
      "![alt \\] text](",
      "  https:&#47;&#47;img.test/post/escaped-alt.png",
      ")",
      "",
      '<img alt="A > B"',
      '  src="https:&#47;&#47;img.test/post/quoted-gt.png"',
      "/>",
    ].join("\n")
    expect(
      extractFallbackImageReferences(containerEdgeCases)
        .map((r) => r.url)
        .sort()
    ).toEqual([
      "https://img.test/post/escaped-alt.png",
      "https://img.test/post/quote-def.png",
      "https://img.test/post/quote-jsx.png",
      "https://img.test/post/quote-md.png",
      "https://img.test/post/quoted-gt.png",
    ])

    // Round 8 P1: list fences, escaped backticks, cross-list-item backticks,
    // and Round 8 P2: data-src vs src, deeply nested brackets, escaped def id
    const listFenceWithRealImage = [
      "<div>",
      "",
      "- ~~~js",
      "  foo",
      "  ~~~",
      "",
      "![real](https://img.test/post/after-list-fence.png)",
    ].join("\n")
    expect(extractFallbackImageReferences(listFenceWithRealImage)).toEqual([
      { url: "https://img.test/post/after-list-fence.png", count: 1 },
    ])

    const listFenceDemoOnly = [
      "<div>",
      "",
      "- ~~~md",
      "  ![demo](https:&#47;&#47;img.test/post/list-demo.png)",
      "  ~~~",
    ].join("\n")
    expect(extractFallbackImageReferences(listFenceDemoOnly)).toEqual([])

    const escapedAndCrossItemBackticks = [
      "<div>",
      "",
      "\\` ![real1](https://img.test/post/escaped-tick.png) \\`",
      "",
      "- `unclosed",
      "- ![real2](https://img.test/post/between-items.png)",
      "- `unclosed",
      "",
      '<img data-a="`" src="https://img.test/post/attr-tick.png" data-b="`" />',
    ].join("\n")
    expect(
      extractFallbackImageReferences(escapedAndCrossItemBackticks)
        .map((r) => r.url)
        .sort()
    ).toEqual([
      "https://img.test/post/attr-tick.png",
      "https://img.test/post/between-items.png",
      "https://img.test/post/escaped-tick.png",
    ])

    const round8CrossNode = [
      "<div>",
      "",
      '    <img data-src="https://ext.test/b"',
      '  src="https:&#47;&#47;img.test/post/real-src.png"',
      "    />",
      "",
      "    ![a [b [c]]](",
      "  https:&#47;&#47;img.test/post/deep-nested.png",
      "    )",
      "",
      "![ref][foo\\]bar]",
      "",
      "    [foo\\]bar]:",
      "  https:&#47;&#47;img.test/post/escaped-def-id.png",
    ].join("\n")
    const round8Urls = extractFallbackImageReferences(round8CrossNode).map(
      (r) => r.url
    )
    expect(round8Urls).toContain("https://img.test/post/real-src.png")
    expect(round8Urls).toContain("https://img.test/post/deep-nested.png")
    expect(round8Urls).toContain("https://img.test/post/escaped-def-id.png")
  })

  it("removes images inside blockquotes/lists without breaking subsequent MDX blocks and supports JSX expression src", () => {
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

    const jsxExpressions = [
      `<img src={"${firstImageUrl}"} alt="literal expr" />`,
      "",
      `<img src={\`${secondImageUrl}\`} alt="template expr" />`,
      "",
      `<img {...{ src: "${firstImageUrl}" }} alt="spread expr" />`,
    ].join("\n")
    expect(extractImageReferences(jsxExpressions)).toEqual([
      { url: firstImageUrl, count: 2 },
      { url: secondImageUrl, count: 1 },
    ])
    const removedJsx = removeImageReferences(jsxExpressions, firstImageUrl)
    expect(removedJsx.removed).toBe(2)
    expect(countImageReference(removedJsx.source, firstImageUrl)).toBe(0)
    expect(countImageReference(removedJsx.source, secondImageUrl)).toBe(1)

    // Round 9 P1: computed property override must NOT delete the live image when
    // deleting the overridden URL!
    const computedOverride = `<img src="${firstImageUrl}" {...{ ["src"]: "${secondImageUrl}" }} />`
    expect(extractImageReferences(computedOverride)).toEqual([
      { url: secondImageUrl, count: 1 },
    ])
    expect(removeImageReferences(computedOverride, firstImageUrl)).toEqual({
      source: computedOverride,
      removed: 0,
    })

    // Round 9 P1: interpolated static template literal & conditional & nested JSX expression
    const interpolatedTemplate = `<img src={\`https://cdn.example.com/images/\${"first"}.png\`} />`
    expect(extractImageReferences(interpolatedTemplate)).toEqual([
      { url: firstImageUrl, count: 1 },
    ])
    expect(removeImageReferences(interpolatedTemplate, firstImageUrl).removed).toBe(1)

    const conditionalSrc = `<img src={true ? "${firstImageUrl}" : ""} />`
    expect(extractImageReferences(conditionalSrc)).toEqual([
      { url: firstImageUrl, count: 1 },
    ])
    expect(() => removeImageReferences(conditionalSrc, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    const nestedExpressionImg = `{true && <img src="${firstImageUrl}" />}`
    expect(extractImageReferences(nestedExpressionImg)).toEqual([
      { url: firstImageUrl, count: 1 },
    ])
    expect(() => removeImageReferences(nestedExpressionImg, firstImageUrl)).toThrow(
      "MEDIA_REFERENCE_REWRITE_FAILED"
    )

    // Round 9 P1: list continuation fence, `- > ~~~js`, multi-line JSX tag ticks,
    // Setext heading boundary, GFM table cell boundary, static concat & `1 > 0` in broken draft
    const listContFence = [
      "<div>",
      "",
      "- item",
      "  ~~~js",
      "  let k = 1",
      "",
      `![real](${firstImageUrl})`,
    ].join("\n")
    expect(extractFallbackImageReferences(listContFence)).toEqual([
      { url: firstImageUrl, count: 1 },
    ])

    const listQuoteFenceDemo = [
      "<div>",
      "",
      "- > ~~~js",
      "  > ![demo](https:&#47;&#47;img.test/post/demo.png)",
      "  > ~~~",
    ].join("\n")
    expect(extractFallbackImageReferences(listQuoteFenceDemo)).toEqual([])

    const multilineTagAndBoundaries = [
      "<div>",
      "",
      "<img",
      `  data-a="\`" src="${firstImageUrl}" data-b="\`"`,
      "/>",
      "",
      "`unclosed",
      "===",
      `![after-setext](${secondImageUrl})`,
      "`unclosed",
      "",
      "| Col1 | Col2 | Col3 |",
      "| --- | --- | --- |",
      "| `left | ![in-table](https://img.test/post/table.png) | `right |",
      "",
      "    <img alt={1 > 0 ? \"a\" : \"b\"}",
      '  src={"https://img.test/post/" + "concat.png"}',
      "    />",
    ].join("\n")
    const r9Urls = extractFallbackImageReferences(multilineTagAndBoundaries).map(
      (r) => r.url
    )
    expect(r9Urls).toContain(firstImageUrl)
    expect(r9Urls).toContain(secondImageUrl)
    expect(r9Urls).toContain("https://img.test/post/table.png")
    expect(r9Urls).toContain("https://img.test/post/concat.png")

    // Round 10 P1: JSX prop & MDX export ESM img, template/concat conditional & numeric,
    // conditional object spread, literal `> ~~~` inside top-level fence, nested list stack,
    // borderless 2-column GFM table vs inline code pipe, list-prefixed / blank-line JSX tag,
    // escaped backtick in template literal & JS comments in JSX expression
    expect(
      extractImageReferences(`<div children={<img src="${firstImageUrl}" />} />`)
    ).toEqual([{ url: firstImageUrl, count: 1 }])
    expect(
      extractImageReferences(
        `export const Photo = () => <img src="${firstImageUrl}" />\n\n<Photo />`
      )
    ).toEqual([{ url: firstImageUrl, count: 1 }])
    expect(
      extractImageReferences(
        `<img src={\`https://cdn.example.com/images/\${true ? "first" : "second"}.png\`} />`
      )
        .map((r) => r.url)
        .sort()
    ).toEqual([firstImageUrl, secondImageUrl])
    expect(
      extractImageReferences(
        `<img src={"https://cdn.example.com/images/" + (false || "first.png")} />`
      )
    ).toEqual([{ url: firstImageUrl, count: 1 }])
    expect(
      extractImageReferences(
        `<img src={\`https://cdn.example.com/images/\${1}.png\`} />`
      )
    ).toEqual([{ url: "https://cdn.example.com/images/1.png", count: 1 }])
    expect(
      extractImageReferences(
        `<img {...(true ? { src: "https://cdn.example.com/images/" + "first.png" } : {})} />`
      )
    ).toEqual([{ url: firstImageUrl, count: 1 }])

    const quoteInsideFenceAndNestedList = [
      "<div>",
      "",
      "~~~md",
      "> ~~~",
      "~~~",
      "",
      `![after-quote-fence](${firstImageUrl})`,
      "",
      "- first",
      "  - second",
      "",
      "  ~~~js",
      "  hi",
      "",
      `![after-nested-list](${secondImageUrl})`,
    ].join("\n")
    expect(
      extractFallbackImageReferences(quoteInsideFenceAndNestedList).map(
        (r) => r.url
      )
    ).toEqual([firstImageUrl, secondImageUrl])

    const borderlessTableAndInlinePipe = [
      "<div>",
      "",
      "A | B",
      "--- | ---",
      `\`left | ![in-2col](${firstImageUrl}) \`right`,
      "",
      "`| ![example-in-code](https://img.test/post/ignored-pipe.png) |`",
    ].join("\n")
    expect(
      extractFallbackImageReferences(borderlessTableAndInlinePipe)
    ).toEqual([{ url: firstImageUrl, count: 1 }])

    const listAndBlankLineJsxTags = [
      "<div>",
      "",
      "- <img",
      `    data-a="\`" src="${firstImageUrl}" data-b="\`"`,
      "  />",
      "",
      "<img",
      "",
      `  data-a="\`" src="${secondImageUrl}" data-b="\`"`,
      "/>",
      "",
      '<img alt={`hi\\`there`} src={"https://img.test/post/" + "tpl-esc.png"} />',
      "",
      '<img alt={/* > } > */ "x"} src={"https://img.test/post/" + "comment.png"} />',
    ].join("\n")
    const r10TagUrls = extractFallbackImageReferences(listAndBlankLineJsxTags).map(
      (r) => r.url
    )
    expect(r10TagUrls).toContain(firstImageUrl)
    expect(r10TagUrls).toContain(secondImageUrl)
    expect(r10TagUrls).toContain("https://img.test/post/tpl-esc.png")
    expect(r10TagUrls).toContain("https://img.test/post/comment.png")
  })
})
