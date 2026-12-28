export function safeRedirect(value: string, fallback = "/") {
  return value.startsWith("/") &&
    !value.startsWith("//") &&
    !/[\\\r\n]/.test(value)
    ? value
    : fallback
}
