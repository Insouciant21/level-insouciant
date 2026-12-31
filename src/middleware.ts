import { measure, observeRequest } from "./server/performance"
import { defineMiddleware } from "astro:middleware"
import { getActionContext } from "astro:actions"
import { publicPageCache } from "./server/public-page-cache"
import {
  readFormDataForOutcome,
  resolveActionResultForForm,
  toFormResponse,
} from "./server/form-submission"
import {
  HttpSignal,
  requestStorage,
  safeRedirect,
} from "./server/request-context"

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url } = context
  const isJsonPost =
    request.method === "POST" &&
    !url.search &&
    request.headers.get("content-type")?.split(";")[0].trim() ===
      "application/json"
  const agentRequest = isJsonPost && url.pathname === "/mcp"
  // Server-to-server Bot Gateway callbacks carry an HMAC signature header
  // instead of browser Origin headers; they are verified in the route handler.
  const gatewayWebhookRequest =
    isJsonPost && url.pathname === "/api/bot/gateway"
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    const origin = request.headers.get("origin")
    const missingOriginAllowed =
      origin === null && (agentRequest || gatewayWebhookRequest)
    if (
      (origin !== url.origin && !missingOriginAllowed) ||
      request.headers.get("sec-fetch-site") === "cross-site"
    ) {
      return new Response("Forbidden origin", { status: 403 })
    }
  }
  const render = () =>
    requestStorage.run(
      { context, memo: new Map(), headers: new Headers() },
      async () => {
        let response: Response
        try {
          const { action } = getActionContext(context)
          if (
            !agentRequest &&
            !gatewayWebhookRequest &&
            action?.calledFrom === "form" &&
            url.pathname !== "/forms"
          ) {
            // Legacy tab compatibility: forms rendered before this release POST
            // to their own page URL with ?_action=<name>. Run the action once via
            // Astro's dispatcher and terminate with PRG/error — never render the
            // page (which could re-issue an old session cookie after logout).
            const result = await action.handler()
            const formData = await readFormDataForOutcome(request, result)
            response = toFormResponse(
              resolveActionResultForForm({
                actionName: action.name,
                result,
                formData,
                originPathname: url.pathname,
              })
            )
          } else {
            response = await next()
          }
        } catch (error) {
          if (!(error instanceof HttpSignal)) throw error
          response = error.location
            ? context.redirect(safeRedirect(error.location), 303)
            : await context.rewrite("/404")
        }
        const headers = new Headers(response.headers)
        for (const cookie of requestStorage.getStore()!.headers.getSetCookie())
          headers.append("set-cookie", cookie)
        if (!headers.has("cache-control")) {
          headers.set("cache-control", "private, no-store")
        }
        headers.set("x-content-type-options", "nosniff")
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
    )
  const timedRender = () => measure("render", render)
  return observeRequest(context.routePattern, () =>
    process.env.NODE_ENV === "production" &&
    process.env.PUBLIC_PAGE_CACHE !== "0"
      ? publicPageCache.respond(request, timedRender)
      : timedRender()
  )
})
