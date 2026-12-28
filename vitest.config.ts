import path from "node:path"
import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

const root = fileURLToPath(new URL(".", import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^astro:actions$/,
        replacement: path.resolve(root, "src/test/astro-actions-shim.ts"),
      },
      {
        find: /^astro:middleware$/,
        replacement: path.resolve(root, "src/test/astro-middleware-shim.ts"),
      },
      {
        find: "@",
        replacement: path.resolve(root, "src"),
      },
    ],
  },
  test: {
    environment: "node",
    exclude: [
      ...configDefaults.exclude,
      "**/.worktrees/**",
      "apps/**",
      "packages/**",
    ],
  },
})
