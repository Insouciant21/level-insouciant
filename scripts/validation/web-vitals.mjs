import { readFile } from "node:fs/promises"
import { chromium } from "playwright"

const target = new URL(process.argv[2] ?? "http://127.0.0.1:4322/")
if (!["localhost", "127.0.0.1"].includes(target.hostname)) {
  throw new Error("Run against the local staging service only")
}
const library = await readFile(
  new URL("./web-vitals.iife.js", import.meta.resolve("web-vitals")),
  "utf8"
)
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
})
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    const values = { LCP: null, INP: null, CLS: null }
    await page.exposeFunction("reportVital", (name, value) => {
      values[name] = value
    })
    await page.addInitScript({
      content:
        library +
        `
      const report = ({name,value}) => window.reportVital(name,value)
      for (const observe of [webVitals.onLCP, webVitals.onINP, webVitals.onCLS])
        observe(report,{ reportAllChanges: true })
    `,
    })
    const response = await page.goto(target.href, { waitUntil: "load" })
    if (!response.ok())
      throw new Error("Unexpected HTTP status " + response.status())
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(1000)
    // Exercise a real input without following links or submitting forms.
    await page.keyboard.press("Tab")
    await page.keyboard.press("PageDown")
    await page.waitForTimeout(1000)
    const timing = await page.evaluate(() => {
      const entry = performance.getEntriesByType("navigation")[0]
      return {
        ttfb: entry.responseStart,
        htmlBytes: entry.decodedBodySize,
        domNodes: document.getElementsByTagName("*").length,
      }
    })
    await page.goto("about:blank")
    console.log(JSON.stringify({ width, ...timing, ...values }))
    await page.close()
  }
} finally {
  await browser.close()
}
