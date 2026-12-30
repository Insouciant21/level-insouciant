const LIGHTBOX_BOUND_KEY = "__levelInsouciantArticleLightboxBound"

export function sanitizeLightboxUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString()
    }
  } catch {
    return null
  }
  return null
}

function getLightboxElements(doc: Document) {
  const dialog = doc.querySelector<HTMLDialogElement>("[data-article-lightbox]")
  if (!dialog) return null
  const img = dialog.querySelector<HTMLImageElement>("[data-lightbox-img]")
  const caption = dialog.querySelector<HTMLElement>("[data-lightbox-caption]")
  const openLink = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-open]")
  if (!img) return null
  return { dialog, img, caption, openLink }
}

export function openArticleLightbox(
  doc: Document,
  sourceImg: HTMLImageElement
): boolean {
  const els = getLightboxElements(doc)
  if (!els) return false

  const rawOriginal = sourceImg.getAttribute("data-lightbox-src")
  const rawDisplayed = sourceImg.getAttribute("src")
  const targetUrl =
    sanitizeLightboxUrl(rawOriginal) ?? sanitizeLightboxUrl(rawDisplayed)
  if (!targetUrl) return false

  const altText = sourceImg.getAttribute("alt")?.trim() ?? ""
  els.img.src = targetUrl
  els.img.alt = altText
  if (els.caption) {
    els.caption.textContent = altText || "原图预览"
  }
  if (els.openLink) {
    els.openLink.href = targetUrl
  }

  if (!els.dialog.open) {
    if (typeof els.dialog.showModal === "function") {
      els.dialog.showModal()
    } else {
      els.dialog.setAttribute("open", "")
    }
  }
  return true
}

export function closeArticleLightbox(doc: Document): void {
  const els = getLightboxElements(doc)
  if (!els) return
  if (els.dialog.open) {
    if (typeof els.dialog.close === "function") {
      els.dialog.close()
    } else {
      els.dialog.removeAttribute("open")
    }
  }
  els.img.removeAttribute("src")
  els.img.alt = ""
}

export function initArticleLightbox(doc: Document = document): () => void {
  const win = doc.defaultView as (Window & Record<string, unknown>) | null
  if (win && win[LIGHTBOX_BOUND_KEY]) {
    return () => {}
  }
  if (win) {
    win[LIGHTBOX_BOUND_KEY] = true
  }

  const handleClick = (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return

    const closeBtn = target.closest("[data-lightbox-close]")
    if (closeBtn) {
      closeArticleLightbox(doc)
      return
    }

    if (
      target instanceof HTMLDialogElement &&
      target.hasAttribute("data-article-lightbox")
    ) {
      // Backdrop click: target is the <dialog> itself rather than its inner frame
      closeArticleLightbox(doc)
      return
    }

    const img = target.closest<HTMLImageElement>(
      "#article-reading-root img[data-lightbox-image]"
    )
    if (!img) return
    if (img.closest("a")) return

    event.preventDefault()
    openArticleLightbox(doc, img)
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    const els = getLightboxElements(doc)
    if (els?.dialog.open) {
      closeArticleLightbox(doc)
    }
  }

  const handleDialogClose = (event: Event) => {
    const target = event.target
    if (
      target instanceof HTMLDialogElement &&
      target.hasAttribute("data-article-lightbox")
    ) {
      const img = target.querySelector<HTMLImageElement>("[data-lightbox-img]")
      if (img) {
        img.removeAttribute("src")
        img.alt = ""
      }
    }
  }

  doc.addEventListener("click", handleClick)
  doc.addEventListener("keydown", handleKeyDown)
  doc.addEventListener("close", handleDialogClose, true)

  return () => {
    doc.removeEventListener("click", handleClick)
    doc.removeEventListener("keydown", handleKeyDown)
    doc.removeEventListener("close", handleDialogClose, true)
    if (win) {
      delete win[LIGHTBOX_BOUND_KEY]
    }
  }
}
