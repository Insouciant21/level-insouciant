import { bindings, defineConfig, triggers } from "cf/config"

const COMPATIBILITY_DATE = "2026-04-01"
const CACHE_CONTROL = "public, max-age=86400, s-maxage=31536000"
const CF_ACCESS_TEAM_DOMAIN = "insouciant21.cloudflareaccess.com"
const ADMIN_EMAILS = "insouciant21@outlook.com,tom2964318290@gmail.com"
const WORKER_FIRST_ROUTES = ["/api/*", "/admin-api/*", "/mcp", "/mcp/*"]

export default defineConfig(({ mode }) => {
  if (mode === "development") {
    return {
      worker: {
        name: "level-insouciant-media-local",
        entrypoint: "./src/worker/dev-index.ts",
        compatibilityDate: COMPATIBILITY_DATE,
        assets: {
          notFoundHandling: "single-page-application",
          runWorkerFirst: [...WORKER_FIRST_ROUTES, "/local-r2/*"],
        },
        env: {
          ASSETS: bindings.assets(),
          BUCKET: bindings.r2({
            name: "insouciant21-pic-local",
          }),
          DB: bindings.d1({
            id: "11111111-1111-4111-8111-111111111111",
            name: "level-insouciant-media-local",
          }),
          PUBLIC_BASE_URL: bindings.text("http://127.0.0.1:8787/local-r2"),
          GC_ENABLED: bindings.text("true"),
          GC_GRACE_SECONDS: bindings.text("300"),
          ALLOWED_ORIGINS: bindings.text(
            "http://127.0.0.1:4321,http://localhost:4321,http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:8787,http://localhost:8787"
          ),
          CACHE_CONTROL: bindings.text(CACHE_CONTROL),
        },
      },
    }
  }

  if (mode === "staging" || mode === "test") {
    return {
      worker: {
        name: "level-insouciant-media-staging",
        entrypoint: "./src/worker/index.ts",
        compatibilityDate: COMPATIBILITY_DATE,
        workersDev: true,
        assets: {
          notFoundHandling: "single-page-application",
          runWorkerFirst: WORKER_FIRST_ROUTES,
        },
        triggers: [triggers.scheduled({ schedule: "*/30 * * * *" })],
        env: {
          ASSETS: bindings.assets(),
          BUCKET: bindings.r2({
            name: "insouciant21-pic-staging",
          }),
          DB: bindings.d1({
            id: "41e6fe10-c56a-4348-965e-64582f8e90dd",
            name: "level-insouciant-media-staging",
          }),
          PUBLIC_BASE_URL: bindings.text("https://pic-staging.moeblue.top"),
          GC_ENABLED: bindings.text("true"),
          GC_GRACE_SECONDS: bindings.text("300"),
          ALLOWED_ORIGINS: bindings.text(
            "http://localhost:4321,http://127.0.0.1:4321"
          ),
          CACHE_CONTROL: bindings.text(CACHE_CONTROL),
          CF_ACCESS_TEAM_DOMAIN: bindings.text(CF_ACCESS_TEAM_DOMAIN),
          ADMIN_EMAILS: bindings.text(ADMIN_EMAILS),
        },
      },
    }
  }

  return {
    worker: {
      name: "level-insouciant-media",
      entrypoint: "./src/worker/index.ts",
      compatibilityDate: COMPATIBILITY_DATE,
      workersDev: false,
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: WORKER_FIRST_ROUTES,
      },
      triggers: [triggers.scheduled({ schedule: "*/30 * * * *" })],
      env: {
        ASSETS: bindings.assets(),
        BUCKET: bindings.r2({
          name: "insouciant21-pic",
        }),
        DB: bindings.d1({
          id: "0160c53d-45f4-47e8-a32b-9bf7eeaf0007",
          name: "level-insouciant-media",
        }),
        PUBLIC_BASE_URL: bindings.text("https://pic.moeblue.top"),
        IMAGE_TRANSFORMS_ENABLED: bindings.text("true"),
        GC_ENABLED: bindings.text("true"),
        GC_GRACE_SECONDS: bindings.text("300"),
        ALLOWED_ORIGINS: bindings.text(
          "https://blog.moeblue.top,https://media.moeblue.top"
        ),
        CACHE_CONTROL: bindings.text(CACHE_CONTROL),
        CF_ACCESS_TEAM_DOMAIN: bindings.text(CF_ACCESS_TEAM_DOMAIN),
        ADMIN_EMAILS: bindings.text(ADMIN_EMAILS),
      },
    },
  }
})
