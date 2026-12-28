export function defineMiddleware<T extends (...args: never[]) => unknown>(
  fn: T
): T {
  return fn
}
