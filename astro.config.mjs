import { defineConfig, passthroughImageService } from "astro/config"
import node from "@astrojs/node"
import react from "@astrojs/react"
import tailwind from "@tailwindcss/vite"
import { fileURLToPath } from "node:url"

export default defineConfig({
  site: "https://blog.moeblue.top",
  output: "server",
  trailingSlash: "never",
  session: false,
  adapter: node({ mode: "standalone", bodySizeLimit: 55 * 1024 * 1024 }),
  integrations: [react()],
  image: {
    service: passthroughImageService(),
  },
  vite: {
    plugins: [tailwind()],
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
  },
  security: {
    checkOrigin: true,
    actionBodySizeLimit: 10 * 1024 * 1024,
    allowedDomains: [
      { protocol: "https", hostname: "blog.moeblue.top" },
      { hostname: "localhost" },
      { hostname: "127.0.0.1" },
    ],
  },
})
