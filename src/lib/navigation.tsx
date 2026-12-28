import { createContext, useContext } from "react"
import type { ComponentProps } from "react"
export const LocationContext = createContext("/")
export function usePathname() {
  return new URL(useContext(LocationContext), "http://localhost").pathname
}
export function useSearchParams() {
  return new URL(useContext(LocationContext), "http://localhost").searchParams
}
const ADMIN_LINK_ORIGINS = new Set([
  "https://blog.moeblue.top",
  "http://localhost",
])

export function isAdminHref(href: unknown): boolean {
  if (typeof href !== "string" || !href || href.startsWith("//")) return false
  if (
    !href.startsWith("/") &&
    !href.startsWith("http://") &&
    !href.startsWith("https://")
  ) {
    return false
  }
  try {
    const parsed = new URL(href, "https://blog.moeblue.top")
    if (href.startsWith("http") && !ADMIN_LINK_ORIGINS.has(parsed.origin)) {
      return false
    }
    return parsed.pathname === "/admin" || parsed.pathname.startsWith("/admin/")
  } catch {
    return false
  }
}

export default function Link({ href, ...props }: ComponentProps<"a">) {
  const adminHref = isAdminHref(href)
  return (
    <a
      href={href}
      {...(adminHref
        ? { "data-astro-reload": "", "data-astro-prefetch": "false" }
        : {})}
      {...props}
    />
  )
}
