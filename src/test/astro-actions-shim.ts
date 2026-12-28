/**
 * Test-time stand-in for Astro's `astro:actions` virtual module.
 * Mirrors Astro 7.5's ActionError codes/statuses and `defineAction` callSafely
 * wrapper so unit tests exercise the real server action error pipeline.
 */

const codeToStatusMap: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  CONTENT_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNPROCESSABLE_CONTENT: 422,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_SERVER_ERROR: 500,
}

export class ActionError extends Error {
  type = "AstroActionError"
  code: string
  status: number

  constructor(params: { code: string; message?: string }) {
    super(params.message)
    this.code = params.code
    this.status = codeToStatusMap[params.code] ?? 500
  }

  static codeToStatus(code: string) {
    return codeToStatusMap[code] ?? 500
  }
}

type ActionHandlerResult<T> =
  { data: T; error?: undefined } | { data?: undefined; error: ActionError }

export function defineAction(options: {
  accept?: "form" | "json"
  handler: (
    input: FormData,
    context?: unknown
  ) => Promise<Record<string, unknown> | void>
}) {
  const fn = async function (
    this: unknown,
    input: FormData
  ): Promise<ActionHandlerResult<Record<string, unknown>>> {
    try {
      if (options.accept === "form" && !(input instanceof FormData)) {
        throw new ActionError({
          code: "UNSUPPORTED_MEDIA_TYPE",
          message: "This action only accepts FormData.",
        })
      }
      const data = (await options.handler.call(this, input)) ?? {}
      return { data, error: undefined }
    } catch (error) {
      if (error instanceof ActionError) {
        return { data: undefined, error }
      }
      return {
        data: undefined,
        error: new ActionError({
          message: error instanceof Error ? error.message : "Unknown error",
          code: "INTERNAL_SERVER_ERROR",
        }),
      }
    }
  }
  return fn
}

function makeClientAction(name: string) {
  const fn = (() =>
    Promise.reject(
      new Error("Client RPC is not available in node unit tests")
    )) as ((...args: unknown[]) => Promise<unknown>) & {
    toString: () => string
  }
  fn.toString = () => `?_action=${name}`
  return fn
}

export const actions: Record<
  string,
  ReturnType<typeof makeClientAction>
> = new Proxy(
  {},
  {
    get: (_target, prop) =>
      typeof prop === "string" ? makeClientAction(prop) : undefined,
  }
) as Record<string, ReturnType<typeof makeClientAction>>

export function getActionContext(context: unknown): {
  action?: {
    calledFrom: "form" | "rpc"
    name: string
    handler: () => Promise<ActionHandlerResult<unknown>>
  }
} {
  void context
  return { action: undefined }
}
