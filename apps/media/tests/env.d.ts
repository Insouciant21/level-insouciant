import type { D1Migration } from "@cloudflare/vitest-plugin"
import type { Env } from "../src/worker/env"

declare module "cloudflare:workers" {
  export const env: Env & { TEST_MIGRATIONS: D1Migration[] }
}

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database
      BUCKET: R2Bucket
      PUBLIC_BASE_URL: string
      GC_ENABLED?: string
      GC_GRACE_SECONDS?: string
      ALLOWED_ORIGINS?: string
      CACHE_CONTROL?: string
      MAX_MULTIPART_BYTES?: string
      TEST_MIGRATIONS: D1Migration[]
    }
  }
}
