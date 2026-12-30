import { Hono, type Context } from "hono"
import type { MediaAssetDto, MediaScope } from "@level-insouciant/media-client"

import {
  canReadUploadSession,
  createUploadSessionInDb,
  getPoolAssetFromDb,
  isPlainObject,
  listPoolAssetsFromDb,
  MediaAppError,
  redactCrossOwnerAsset,
  renameAssetInDb,
  restoreAssetInDb,
  saveBufferedImageWithSession,
  trashAssetInDb,
} from "../asset-service"
import {
  authenticateBearerToken,
  type AppVariables,
  type TokenPrincipal,
} from "../auth"
import { toUploadSessionDto, type UploadSessionRow } from "../db"
import { getAllowedOrigins, type Env } from "../env"
import { readBoundedBody } from "../http-utils"
import { importImageFromUrl } from "../url-import"

const MAX_MCP_INLINE_BYTES = 512 * 1024
// Maximum base64 characters for 512 KiB = ceil(524288 / 3) * 4 = 699052
const MAX_MCP_INLINE_BASE64_CHARS = Math.ceil(MAX_MCP_INLINE_BYTES / 3) * 4
const MAX_MCP_REQUEST_BYTES = 768 * 1024
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-03-26", "2024-11-05"]

const MCP_TOOLS = [
  {
    name: "list_assets",
    description:
      "List uploaded media assets with optional search query and status filter.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        status: { type: "string", enum: ["active", "trashed", "all"] },
        mimeType: {
          type: "string",
          enum: ["image/jpeg", "image/png", "image/webp", "image/gif"],
        },
        sort: {
          type: "string",
          enum: ["created_desc", "created_asc", "size_desc", "size_asc"],
        },
        page: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: "get_asset",
    description: "Get metadata and public URL of a media asset by ID.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
  {
    name: "create_upload",
    description:
      "Create a short-lived direct binary upload session (supports up to 50 MiB via HTTP PUT).",
    inputSchema: {
      type: "object",
      required: ["filename", "mimeType", "sizeBytes"],
      properties: {
        filename: { type: "string" },
        displayName: { type: "string" },
        mimeType: {
          type: "string",
          enum: ["image/jpeg", "image/png", "image/webp", "image/gif"],
        },
        sizeBytes: { type: "integer", minimum: 1 },
        sha256: { type: "string" },
        idempotencyKey: { type: "string" },
      },
    },
  },
  {
    name: "get_upload_status",
    description:
      "Check the status of an upload session and retrieve the created asset once completed.",
    inputSchema: {
      type: "object",
      required: ["uploadId"],
      properties: {
        uploadId: { type: "string" },
      },
    },
  },
  {
    name: "upload_small_image",
    description:
      "Upload a small image (<= 512 KiB) inline via base64. For larger images, use create_upload.",
    inputSchema: {
      type: "object",
      required: ["filename", "mimeType", "base64"],
      properties: {
        filename: { type: "string" },
        displayName: { type: "string" },
        mimeType: {
          type: "string",
          enum: ["image/jpeg", "image/png", "image/webp", "image/gif"],
        },
        base64: { type: "string" },
      },
    },
  },
  {
    name: "import_image_from_url",
    description:
      "Fetch a public external image URL (<= 20 MiB), validate magic bytes, deduplicate by SHA-256, and store it permanently in R2.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        displayName: { type: "string" },
      },
    },
  },
  {
    name: "rename_asset",
    description: "Update the display name of an asset.",
    inputSchema: {
      type: "object",
      required: ["id", "displayName"],
      properties: {
        id: { type: "string" },
        displayName: { type: "string" },
      },
    },
  },
  {
    name: "trash_asset",
    description:
      "Move an active asset into the trash (reversible, public URL remains accessible).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
  {
    name: "restore_asset",
    description: "Restore a trashed asset back to active status.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
] as const

class McpInvalidParamsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpInvalidParamsError"
  }
}

const ACCEPTED_MIMES_SET = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
])
const ASSET_STATUS_FILTER_SET = new Set(["active", "trashed", "all"])
const ASSET_SORT_SET = new Set([
  "created_desc",
  "created_asc",
  "size_desc",
  "size_asc",
])

function assertOptionalString(
  args: Record<string, unknown>,
  key: string
): void {
  const val = args[key]
  if (val !== undefined && typeof val !== "string") {
    throw new McpInvalidParamsError(`Field "${key}" must be a string`)
  }
}

function assertRequiredString(
  args: Record<string, unknown>,
  key: string
): void {
  const val = args[key]
  if (typeof val !== "string") {
    throw new McpInvalidParamsError(`Field "${key}" must be a string`)
  }
}

function assertOptionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max?: number
): void {
  const val = args[key]
  if (val === undefined) return
  if (
    typeof val !== "number" ||
    !Number.isInteger(val) ||
    val < min ||
    (max !== undefined && val > max)
  ) {
    throw new McpInvalidParamsError(`Field "${key}" must be a valid integer`)
  }
}

function assertRequiredInt(
  args: Record<string, unknown>,
  key: string,
  min: number
): void {
  const val = args[key]
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    throw new McpInvalidParamsError(`Field "${key}" must be a valid integer`)
  }
}

function validateMcpToolArgs(
  toolName: string,
  args: Record<string, unknown>
): void {
  switch (toolName) {
    case "list_assets":
      assertOptionalString(args, "query")
      assertOptionalString(args, "status")
      if (
        typeof args.status === "string" &&
        !ASSET_STATUS_FILTER_SET.has(args.status)
      ) {
        throw new McpInvalidParamsError('Field "status" has invalid enum value')
      }
      assertOptionalString(args, "mimeType")
      if (
        typeof args.mimeType === "string" &&
        !ACCEPTED_MIMES_SET.has(args.mimeType)
      ) {
        throw new McpInvalidParamsError('Field "mimeType" has invalid enum value')
      }
      assertOptionalString(args, "sort")
      if (typeof args.sort === "string" && !ASSET_SORT_SET.has(args.sort)) {
        throw new McpInvalidParamsError('Field "sort" has invalid enum value')
      }
      assertOptionalInt(args, "page", 1)
      assertOptionalInt(args, "pageSize", 1, 100)
      return

    case "get_asset":
    case "trash_asset":
    case "restore_asset":
      assertRequiredString(args, "id")
      return

    case "rename_asset":
      assertRequiredString(args, "id")
      assertRequiredString(args, "displayName")
      return

    case "create_upload":
      assertRequiredString(args, "filename")
      assertOptionalString(args, "displayName")
      assertRequiredString(args, "mimeType")
      if (!ACCEPTED_MIMES_SET.has(args.mimeType as string)) {
        throw new McpInvalidParamsError('Field "mimeType" has invalid enum value')
      }
      assertRequiredInt(args, "sizeBytes", 1)
      assertOptionalString(args, "sha256")
      assertOptionalString(args, "idempotencyKey")
      return

    case "import_image_from_url":
      assertRequiredString(args, "url")
      assertOptionalString(args, "displayName")
      return

    case "get_upload_status":
      assertRequiredString(args, "uploadId")
      return

    case "upload_small_image":
      assertRequiredString(args, "filename")
      assertOptionalString(args, "displayName")
      assertRequiredString(args, "mimeType")
      if (!ACCEPTED_MIMES_SET.has(args.mimeType as string)) {
        throw new McpInvalidParamsError('Field "mimeType" has invalid enum value')
      }
      assertRequiredString(args, "base64")
      return

    default:
      return
  }
}

function requireToolScope(principal: TokenPrincipal, ...scopes: MediaScope[]) {
  if (!scopes.some((s) => principal.scopes.has(s))) {
    throw new MediaAppError("FORBIDDEN", 403)
  }
}

function decodeBoundedBase64(base64: string): Uint8Array {
  // Reject obviously oversized strings before regex/atob allocation.
  if (base64.length > MAX_MCP_INLINE_BASE64_CHARS + 128) {
    throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 400)
  }
  const cleaned = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "")
  if (cleaned.length > MAX_MCP_INLINE_BASE64_CHARS) {
    throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 400)
  }
  let binary: string
  try {
    binary = atob(cleaned)
  } catch {
    throw new MediaAppError("INVALID_MEDIA_FILE", 400)
  }
  if (binary.length > MAX_MCP_INLINE_BYTES) {
    throw new MediaAppError("MEDIA_FILE_TOO_LARGE", 400)
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

async function runTool(
  env: Env,
  principal: TokenPrincipal,
  originUrl: string,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case "list_assets": {
      requireToolScope(principal, "assets:read")
      return listPoolAssetsFromDb(env, {
        pool: principal.pool,
        query: typeof args.query === "string" ? args.query : undefined,
        status: typeof args.status === "string" ? args.status : undefined,
        mimeType:
          typeof args.mimeType === "string" ? args.mimeType : undefined,
        sort: typeof args.sort === "string" ? args.sort : undefined,
        page: typeof args.page === "number" ? args.page : undefined,
        pageSize: typeof args.pageSize === "number" ? args.pageSize : undefined,
      })
    }

    case "get_asset": {
      requireToolScope(principal, "assets:read")
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (!id) throw new MediaAppError("MEDIA_ASSET_NOT_FOUND", 404)
      return getPoolAssetFromDb(env, principal.pool, id)
    }

    case "create_upload": {
      requireToolScope(principal, "uploads:delegate", "assets:upload")
      const { session } = await createUploadSessionInDb(env, {
        pool: principal.pool,
        filename: typeof args.filename === "string" ? args.filename : "",
        displayName:
          typeof args.displayName === "string" ? args.displayName : undefined,
        mimeType: typeof args.mimeType === "string" ? args.mimeType : "",
        sizeBytes:
          typeof args.sizeBytes === "number" ? args.sizeBytes : Number.NaN,
        sha256: typeof args.sha256 === "string" ? args.sha256 : null,
        createdBy: principal.tokenId,
        canReadAllAssets: principal.scopes.has("assets:read"),
        originUrl,
        idempotencyKey:
          typeof args.idempotencyKey === "string" ? args.idempotencyKey : null,
      })
      return session
    }

    case "get_upload_status": {
      requireToolScope(
        principal,
        "assets:read",
        "uploads:delegate",
        "assets:upload"
      )
      const uploadId =
        typeof args.uploadId === "string" ? args.uploadId.trim() : ""
      if (!uploadId) throw new MediaAppError("MEDIA_UPLOAD_NOT_FOUND", 404)

      const row = await env.DB.prepare(
        `SELECT * FROM upload_sessions WHERE id = ?`
      )
        .bind(uploadId)
        .first<UploadSessionRow>()
      if (!row) throw new MediaAppError("MEDIA_UPLOAD_NOT_FOUND", 404)
      if (!canReadUploadSession(principal, row)) {
        throw new MediaAppError("FORBIDDEN", 403)
      }

      let asset: MediaAssetDto | null = null
      if (row.status === "COMPLETED") {
        try {
          const fullDto = await getPoolAssetFromDb(env, row.pool, row.asset_id)
          asset = principal.scopes.has("assets:read")
            ? fullDto
            : redactCrossOwnerAsset(fullDto, row)
        } catch (error) {
          if (!(error instanceof MediaAppError && error.status === 404)) {
            throw error
          }
        }
      }
      return toUploadSessionDto(row, originUrl, { asset })
    }

    case "upload_small_image": {
      requireToolScope(principal, "assets:upload")
      const filename =
        typeof args.filename === "string" ? args.filename.trim() : ""
      const mimeTypeRaw =
        typeof args.mimeType === "string" ? args.mimeType.trim() : ""
      const base64 = typeof args.base64 === "string" ? args.base64 : ""
      if (!filename || !base64) {
        throw new MediaAppError("INVALID_MEDIA_FILE", 400)
      }

      const bytes = decodeBoundedBase64(base64)
      const { asset, deduplicated } = await saveBufferedImageWithSession(env, {
        pool: principal.pool,
        filename,
        displayName:
          typeof args.displayName === "string" ? args.displayName : undefined,
        mimeType: mimeTypeRaw,
        bytes,
        maxBytes: MAX_MCP_INLINE_BYTES,
        createdBy: principal.tokenId,
        canReadAllAssets: principal.scopes.has("assets:read"),
      })

      return {
        ...asset,
        deduplicated,
        markdown: `![${asset.displayName}](${asset.publicUrl})`,
      }
    }

    case "import_image_from_url": {
      requireToolScope(principal, "assets:upload")
      const url = typeof args.url === "string" ? args.url.trim() : ""
      if (!url) throw new MediaAppError("INVALID_IMPORT_URL", 400)
      const { asset, deduplicated } = await importImageFromUrl(env, {
        pool: principal.pool,
        url,
        displayName:
          typeof args.displayName === "string" ? args.displayName : undefined,
        createdBy: principal.tokenId,
        canReadAllAssets: principal.scopes.has("assets:read"),
      })
      return {
        ...asset,
        deduplicated,
        markdown: `![${asset.displayName}](${asset.publicUrl})`,
      }
    }

    case "rename_asset": {
      requireToolScope(principal, "assets:rename")
      const id = typeof args.id === "string" ? args.id.trim() : ""
      const displayName =
        typeof args.displayName === "string" ? args.displayName : ""
      return renameAssetInDb(env, principal.pool, id, displayName)
    }

    case "trash_asset": {
      requireToolScope(principal, "assets:trash")
      const id = typeof args.id === "string" ? args.id.trim() : ""
      return trashAssetInDb(env, principal.pool, id)
    }

    case "restore_asset": {
      requireToolScope(principal, "assets:restore")
      const id = typeof args.id === "string" ? args.id.trim() : ""
      return restoreAssetInDb(env, principal.pool, id)
    }

    default:
      throw new MediaAppError("UNKNOWN_TOOL", 404)
  }
}

async function handleMcpPost(
  c: Context<{ Bindings: Env; Variables: AppVariables }>
) {
  // MCP 2025-11-25 Streamable HTTP transport checks:
  // 1. Validate Origin if present (non-browser clients without Origin are allowed).
  const origin = c.req.header("Origin")?.trim()
  if (origin) {
    const requestOrigin = new URL(c.req.url).origin
    const allowed = getAllowedOrigins(c.env)
    if (origin !== requestOrigin && !allowed.has(origin)) {
      return c.json({ error: "FORBIDDEN" }, 403)
    }
  }

  // 2. Validate MCP-Protocol-Version header if present.
  const protocolHeader = c.req.header("MCP-Protocol-Version")?.trim()
  if (protocolHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolHeader)) {
    return c.json({ error: "UNSUPPORTED_PROTOCOL_VERSION" }, 400)
  }

  // 3. Authenticate Bearer token.
  const principal = await authenticateBearerToken(c)
  if (!principal) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "AUTH_REQUIRED" },
      },
      401
    )
  }

  // 4. Read bounded request body BEFORE JSON.parse to protect Worker memory.
  let rawBytes: Uint8Array
  try {
    rawBytes = await readBoundedBody(
      c.req.raw,
      MAX_MCP_REQUEST_BYTES,
      "MEDIA_FILE_TOO_LARGE",
      413
    )
  } catch (error) {
    const status = error instanceof MediaAppError ? error.status : 413
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "PAYLOAD_TOO_LARGE" },
      },
      status
    )
  }

  let rawReq: unknown
  try {
    rawReq = JSON.parse(new TextDecoder().decode(rawBytes))
  } catch {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      },
      400
    )
  }

  if (!isPlainObject(rawReq)) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
      400
    )
  }

  if (rawReq.jsonrpc !== "2.0" || typeof rawReq.method !== "string") {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
      400
    )
  }

  const hasId = Object.prototype.hasOwnProperty.call(rawReq, "id")
  if (!hasId) {
    return c.body(null, 202)
  }

  // MCP 2025-11-25: Request IDs MUST be a string or an integer (never null/object/float/boolean).
  const rawId = rawReq.id
  const validId =
    typeof rawId === "string" ||
    (typeof rawId === "number" && Number.isInteger(rawId))
  if (!validId) {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request ID" },
      },
      400
    )
  }

  const id = rawId as string | number
  const method = rawReq.method

  if (
    rawReq.params !== undefined &&
    !isPlainObject(rawReq.params)
  ) {
    return c.json(
      {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params" },
      },
      400
    )
  }
  const params = (rawReq.params as Record<string, unknown> | undefined) ?? {}

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string"
        ? params.protocolVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0]!
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : SUPPORTED_PROTOCOL_VERSIONS[0]!

    return c.json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: {
          name: "moeblue-media",
          version: "1.0.0",
        },
      },
    })
  }

  if (method === "ping") {
    return c.json({ jsonrpc: "2.0", id, result: {} })
  }

  if (method === "tools/list") {
    return c.json({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    })
  }

  if (method === "tools/call") {
    if (typeof params.name !== "string" || !params.name.trim()) {
      return c.json(
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid tool name" },
        },
        400
      )
    }

    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return c.json(
        {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid tool arguments" },
        },
        400
      )
    }

    const toolName = params.name.trim()
    const toolArgs =
      (params.arguments as Record<string, unknown> | undefined) ?? {}

    try {
      validateMcpToolArgs(toolName, toolArgs)
    } catch (error) {
      return c.json(
        {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message:
              error instanceof Error ? error.message : "Invalid tool arguments",
          },
        },
        400
      )
    }

    try {
      const originUrl = new URL(c.req.url).origin
      const output = await runTool(
        c.env,
        principal,
        originUrl,
        toolName,
        toolArgs
      )
      return c.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output) }],
          structuredContent:
            typeof output === "object" && output !== null ? output : undefined,
        },
      })
    } catch (error) {
      const code =
        error instanceof MediaAppError ? error.code : "MEDIA_REQUEST_FAILED"
      if (code === "UNKNOWN_TOOL") {
        return c.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        })
      }
      return c.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: code }],
        },
      })
    }
  }

  return c.json({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  })
}

function handleMcpMethodNotAllowed(
  c: Context<{ Bindings: Env; Variables: AppVariables }>
) {
  c.header("Allow", "POST")
  return c.json({ error: "METHOD_NOT_ALLOWED" }, 405)
}

export function createMcpRoutes() {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>()

  router.post("/mcp", handleMcpPost)
  router.post("/mcp/", handleMcpPost)
  router.all("/mcp", handleMcpMethodNotAllowed)
  router.all("/mcp/", handleMcpMethodNotAllowed)
  router.all("/mcp/*", (c) => c.json({ error: "NOT_FOUND" }, 404))

  return router
}
