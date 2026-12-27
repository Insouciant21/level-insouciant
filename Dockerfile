FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/media-client/package.json ./packages/media-client/package.json
COPY apps/media/package.json ./apps/media/package.json
RUN pnpm --filter 'level-insouciant...' --fail-if-no-match install --frozen-lockfile

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/media-client/package.json ./packages/media-client/package.json
COPY apps/media/package.json ./apps/media/package.json
RUN pnpm --filter 'level-insouciant...' --fail-if-no-match install --prod --frozen-lockfile --os linux --cpu x64 --libc glibc \
  && rm -rf \
    /app/node_modules/.pnpm/prisma@* \
    /app/node_modules/.pnpm/@prisma+studio-core@* \
    /app/node_modules/.pnpm/@prisma+engines@* \
    /app/node_modules/.pnpm/@prisma+dev@* \
    /app/node_modules/.pnpm/@electric-sql+pglite@* \
    /app/node_modules/.pnpm/effect@* \
    /app/node_modules/.pnpm/elkjs@* \
    /app/node_modules/.pnpm/@ts-morph+* \
    /app/node_modules/.pnpm/typescript@* \
    /app/node_modules/.pnpm/@rolldown+binding-* \
    /app/node_modules/.pnpm/rolldown@* \
    /app/node_modules/.pnpm/@esbuild+* \
    /app/node_modules/.pnpm/esbuild@* \
    /app/node_modules/.pnpm/lightningcss-* \
    /app/node_modules/.pnpm/lightningcss@* \
    /app/node_modules/.pnpm/@img+sharp* \
    /app/node_modules/.pnpm/sharp@* \
    /app/node_modules/.pnpm/@astrojs+compiler* \
    /app/node_modules/.pnpm/tsx@* \
    /app/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime/query_compiler_*_bg.cockroachdb.* \
    /app/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime/query_compiler_*_bg.mysql.* \
    /app/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime/query_compiler_*_bg.sqlite.* \
    /app/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime/query_compiler_*_bg.sqlserver.* \
    /app/node_modules/.pnpm/@prisma+client@*/node_modules/@prisma/client/runtime/*.map \
  && find /app/node_modules -xtype l -delete

FROM deps AS builder
COPY . .
RUN pnpm --filter @level-insouciant/media-client build \
  && pnpm build \
  && mkdir -p /app/.prisma-generated \
  && PRISMA_CLIENT_DIR="$(node -e 'const path = require("node:path"); console.log(path.resolve(path.dirname(require.resolve("@prisma/client/package.json")), "../../.prisma/client"))')" \
  && cp -a "$PRISMA_CLIENT_DIR" /app/.prisma-generated/client

FROM deps AS migrate
ENV NODE_ENV=production
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY docker ./docker
ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

FROM base AS runner
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs astro
COPY --from=prod-deps --chown=astro:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=astro:nodejs /app/packages/media-client/package.json ./packages/media-client/package.json
COPY --from=builder --chown=astro:nodejs /app/packages/media-client/dist ./packages/media-client/dist
COPY --from=builder --chown=astro:nodejs /app/.prisma-generated/client ./node_modules/.prisma/client
COPY --from=builder --chown=astro:nodejs /app/dist ./dist
COPY --from=builder --chown=astro:nodejs /app/package.json ./package.json
COPY --chown=astro:nodejs docker ./docker
USER astro
EXPOSE 3000
ENTRYPOINT ["/app/docker/entrypoint.sh"]
CMD ["node", "dist/server/entry.mjs"]
