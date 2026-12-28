export function readSearchQuery(searchParams: URLSearchParams): string {
  return (searchParams.get("q") ?? "").trim()
}
