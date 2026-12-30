// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import {
  closeArticleLightbox,
  initArticleLightbox,
  sanitizeLightboxUrl,
} from "@/lib/article-lightbox"

describe("article image lightbox", () => {
  it("sanitizes allowed URLs and rejects unsafe schemes", () => {
    expect(sanitizeLightboxUrl("https://pic.moeblue.top/images/a.png")).toBe(
      "https://pic.moeblue.top/images/a.png"
    )
    expect(sanitizeLightboxUrl("/covers/demo.jpg")).toBe("/covers/demo.jpg")
    expect(sanitizeLightboxUrl("//evil.example/x.png")).toBeNull()
    expect(sanitizeLightboxUrl("javascript:alert(1)")).toBeNull()
    expect(sanitizeLightboxUrl("data:image/svg+xml,<svg/>")).toBeNull()
    expect(sanitizeLightboxUrl("")).toBeNull()
  })

  it("opens full-resolution image on click, skips linked images, and closes via button/backdrop", () => {
    document.body.innerHTML = `
      <article id="article-reading-root">
        <img
          id="plain-img"
          src="https://pic.moeblue.top/cdn-cgi/image/width=1440/media/shot.png"
          data-lightbox-image=""
          data-lightbox-src="https://pic.moeblue.top/media/shot.png"
          alt="架构示意图"
        />
        <a href="https://example.com">
          <img
            id="linked-img"
            src="https://pic.moeblue.top/media/badge.png"
            data-lightbox-image=""
            data-lightbox-src="https://pic.moeblue.top/media/badge.png"
            alt="徽章"
          />
        </a>
      </article>
      <dialog data-article-lightbox>
        <div data-lightbox-frame>
          <img data-lightbox-img />
          <span data-lightbox-caption></span>
          <a data-lightbox-open href="#">原图</a>
          <button type="button" data-lightbox-close>关闭</button>
        </div>
      </dialog>
    `

    const dialog = document.querySelector<HTMLDialogElement>(
      "[data-article-lightbox]"
    )!
    dialog.showModal = vi.fn(() => {
      dialog.setAttribute("open", "")
    })
    dialog.close = vi.fn(() => {
      dialog.removeAttribute("open")
    })

    const cleanup = initArticleLightbox(document)
    try {
      // Linked image does NOT open lightbox
      const linkedImg = document.getElementById("linked-img")!
      linkedImg.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(dialog.open).toBe(false)

      // Plain image opens lightbox with original full-res data-lightbox-src
      const plainImg = document.getElementById("plain-img")!
      plainImg.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(dialog.open).toBe(true)
      const lbImg = dialog.querySelector<HTMLImageElement>("[data-lightbox-img]")!
      const lbCap = dialog.querySelector<HTMLElement>("[data-lightbox-caption]")!
      const lbLink = dialog.querySelector<HTMLAnchorElement>(
        "[data-lightbox-open]"
      )!
      expect(lbImg.src).toBe("https://pic.moeblue.top/media/shot.png")
      expect(lbImg.alt).toBe("架构示意图")
      expect(lbCap.textContent).toBe("架构示意图")
      expect(lbLink.href).toBe("https://pic.moeblue.top/media/shot.png")

      // Backdrop click closes lightbox and clears src
      dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(dialog.open).toBe(false)
      expect(lbImg.getAttribute("src")).toBeNull()

      // Re-open and close via close button
      plainImg.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(dialog.open).toBe(true)
      dialog
        .querySelector<HTMLButtonElement>("[data-lightbox-close]")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }))
      expect(dialog.open).toBe(false)

      closeArticleLightbox(document)
    } finally {
      cleanup()
    }
  })
})
