import tseslint from "typescript-eslint"

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**", ".cloudflare/**", ".wrangler/**"] },
  ...tseslint.configs.recommended
)
