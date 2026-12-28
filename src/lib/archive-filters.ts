/**
 * Progressive DOM filtering for SSR-rendered /articles and /tags pages.
 * Zero React hydration: SSR renders the full list, and this module toggles
 * visibility on matching elements after page load. Idempotent per root node.
 */

const ACTIVE_CLASSES = [
  "border-primary/70",
  "bg-primary",
  "text-primary-foreground",
]
const INACTIVE_CLASSES = [
  "text-muted-foreground",
  "hover:border-foreground/30",
  "hover:text-foreground",
]

function bindOnce(root: Element, init: (root: Element) => void) {
  if (root.getAttribute("data-filter-ready") === "1") return
  root.setAttribute("data-filter-ready", "1")
  init(root)
}

export function initArchiveFilters(doc: ParentNode = document) {
  doc.querySelectorAll("[data-archive-filter]").forEach((root) => {
    bindOnce(root, (el) => {
      const input = el.querySelector<HTMLInputElement>("[data-archive-query]")
      const items = Array.from(
        el.querySelectorAll<HTMLElement>("[data-archive-item]")
      )
      const pills = Array.from(
        el.querySelectorAll<HTMLButtonElement>("[data-category-filter]")
      )
      const clearBtn = el.querySelector<HTMLButtonElement>(
        "[data-archive-clear-query]"
      )
      const resetBtn = el.querySelector<HTMLButtonElement>(
        "[data-archive-reset]"
      )
      const countEl = el.querySelector<HTMLElement>("[data-archive-count]")
      const emptyEl = el.querySelector<HTMLElement>("[data-archive-empty]")
      const listEl = el.querySelector<HTMLElement>("[data-archive-list]")
      if (!input || !countEl || !emptyEl || !listEl) return

      let selectedCategory = "ALL"

      const apply = () => {
        const query = input.value.trim().toLowerCase()
        let shown = 0
        for (const item of items) {
          const categoryOk =
            selectedCategory === "ALL" ||
            item.getAttribute("data-category") === selectedCategory
          const searchOk =
            !query || (item.getAttribute("data-search") ?? "").includes(query)
          const visible = categoryOk && searchOk
          item.style.display = visible ? "" : "none"
          if (visible) shown++
        }

        for (const pill of pills) {
          const active =
            pill.getAttribute("data-category-filter") === selectedCategory
          pill.setAttribute("aria-pressed", active ? "true" : "false")
          for (const cls of ACTIVE_CLASSES) pill.classList.toggle(cls, active)
          for (const cls of INACTIVE_CLASSES)
            pill.classList.toggle(cls, !active)
        }

        if (clearBtn) clearBtn.style.display = input.value ? "" : "none"
        if (resetBtn) {
          resetBtn.style.display =
            selectedCategory !== "ALL" || input.value ? "" : "none"
        }
        countEl.textContent = `DISPLAYING ${shown} / ${items.length} RECORDS`
        listEl.style.display = shown > 0 ? "" : "none"
        emptyEl.style.display = shown > 0 ? "none" : ""
      }

      input.addEventListener("input", apply)
      for (const pill of pills) {
        pill.addEventListener("click", () => {
          selectedCategory = pill.getAttribute("data-category-filter") ?? "ALL"
          apply()
        })
      }
      clearBtn?.addEventListener("click", () => {
        input.value = ""
        apply()
      })
      resetBtn?.addEventListener("click", () => {
        selectedCategory = "ALL"
        input.value = ""
        apply()
      })
    })
  })
}

export function initTagFilters(doc: ParentNode = document) {
  doc.querySelectorAll("[data-tags-filter]").forEach((root) => {
    bindOnce(root, (el) => {
      const input = el.querySelector<HTMLInputElement>("[data-tag-query]")
      const links = Array.from(
        el.querySelectorAll<HTMLElement>("[data-tag-link]")
      )
      const sections = Array.from(
        el.querySelectorAll<HTMLElement>("[data-tag-section]")
      )
      const clearBtn = el.querySelector<HTMLButtonElement>("[data-tag-clear]")
      const countEl = el.querySelector<HTMLElement>("[data-tag-count]")
      const emptyEl = el.querySelector<HTMLElement>("[data-tag-empty]")
      const linksWrap = el.querySelector<HTMLElement>("[data-tag-links]")
      const sectionsWrap = el.querySelector<HTMLElement>("[data-tag-sections]")
      if (!input || !countEl || !emptyEl || !linksWrap || !sectionsWrap) return

      const matches = (node: HTMLElement, query: string) =>
        !query ||
        (node.getAttribute("data-tag-name") ?? "").includes(query) ||
        (node.getAttribute("data-tag-slug") ?? "").includes(query)

      const apply = () => {
        const query = input.value.trim().toLowerCase()
        let visible = 0
        for (const link of links) {
          const ok = matches(link, query)
          link.style.display = ok ? "" : "none"
          if (ok) visible++
        }
        for (const section of sections) {
          section.style.display = matches(section, query) ? "" : "none"
        }

        if (clearBtn) clearBtn.style.display = input.value ? "" : "none"
        countEl.textContent = `${visible} 个主题`
        linksWrap.style.display = visible > 0 ? "" : "none"
        sectionsWrap.style.display = visible > 0 ? "" : "none"
        emptyEl.style.display = visible > 0 ? "none" : ""
      }

      input.addEventListener("input", apply)
      clearBtn?.addEventListener("click", () => {
        input.value = ""
        apply()
      })
    })
  })
}
