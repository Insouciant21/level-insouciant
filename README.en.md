# Level Insouciant

[简体中文](./README.md)

Level Insouciant is a self-hosted small blog CMS built with Astro and PostgreSQL. It combines a responsive public blog with an administration console, making it suitable both as a deployable personal blog and as a foundation for custom content-driven sites.

Live demo: [blog.moeblue.top](https://blog.moeblue.top)

## Features

- Markdown/MDX articles with GFM, mathematics, syntax highlighting, and a table of contents.
- Drafts, categories, tags, full-text search, revision history, and cover management.
- Responsive home, archive, article, category, tag, search, and about pages.
- Generated Sitemap, RSS, robots.txt, and Open Graph images.
- User registration and sign-in, profiles, threaded comments, likes, and view statistics.
- Administration for articles, comments, tags, media, statistics, and site settings.
- Media storage connects to the standalone Media Service (`apps/media` on Cloudflare Workers + R2 + D1 + Access), supporting 50 MiB direct session uploads, atomic SHA-256 deduplication, lossless dimension extraction, Cloudflare Image Transformations presets, external URL import to R2, protected purge, article reference cleanup, and exact-URL CDN cache purging.
- Includes the Studio Light-table media console, AI Agent MCP endpoint, Typora CLI uploader, and dedicated PicGo Desktop / CLI plugin (`packages/picgo-plugin-moeblue-media`).
- Docker Compose deployment with automatic Prisma migrations before the Web service starts.

## Technology

- **Blog app**: Astro 7 SSR + Node adapter, React 19, TypeScript, Tailwind CSS 4, Radix UI, Motion, Tiptap, CodeMirror, MDX, PostgreSQL, Prisma 7, Auth.js Core
- **Standalone media service (`apps/media`)**: Cloudflare Workers, R2, D1, Cloudflare Access, Hono, React 19, `@base-ui/react`, Tailwind CSS 4, Cloudflare `cf` CLI 1.4, `@cloudflare/vite-plugin` 2.2
- **Tooling & testing**: pnpm 11 monorepo, Vitest, Testing Library, ESLint, Docker Compose

## Quick start

You can deploy with Docker Compose or run a local development environment. Both paths require PostgreSQL.

### Local development

Local development requires Node.js 24, pnpm 11, and an accessible PostgreSQL database.

```bash
git clone https://github.com/Insouciant21/level-insouciant.git
cd level-insouciant
corepack enable
pnpm install
cp .env.example .env
pnpm prisma generate
pnpm prisma migrate dev
pnpm dev
```

The development server runs at <http://localhost:4321> by default. Set `SITE_URL` to the URL you actually use during development.

## Environment variables

`.env.example` is a non-secret configuration template. `.env` is ignored by Git; never commit passwords, access keys, or sensitive production URL parameters.

### Application and authentication

| Variable                 | Required | Description                                                                                                                |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`           | Yes      | PostgreSQL connection URL used by the application and, by default, migrations.                                             |
| `DIRECT_URL`             | No       | Direct migration URL for providers where the runtime URL uses a connection pooler.                                         |
| `SITE_URL`                | Yes      | Public site URL for SEO; restart after changing it.                                                                        |
| `AUTH_SECRET`            | Yes      | Random secret used by Auth.js to protect sessions and tokens.                                                              |
| `ADMIN_EMAIL`            | Yes      | Bootstrap administrator email address.                                                                                     |
| `ADMIN_PASSWORD`         | Yes      | Bootstrap administrator password. The administrator is created on the first login with these credentials.                  |
| `DATABASE_HOST_OVERRIDE` | No       | Replaces the host in `DATABASE_URL` at container runtime; Compose sets it to `postgresql`.                                 |
| `DATABASE_NAME_OVERRIDE` | No       | Replaces the database name at container runtime; Compose sets it to `level-insouciant`.                                    |

`ADMIN_EMAIL` and `ADMIN_PASSWORD` only bootstrap the first administrator. If no user with that email exists, a login whose credentials match these variables creates the administrator. Changing the variables later does not change the password already stored in the database; manage the existing account from the administration console.

### Media storage

The blog connects to the standalone media service `apps/media` (Cloudflare Workers + R2 + D1 + Access), incrementally syncing asset projections into PostgreSQL via `/api/v1/changes` with protected purge (linked article cleanup + Cloudflare Zone exact-URL CDN cache purging).

| Variable                  | Required | Description                                                                                 |
| ------------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `MEDIA_SERVICE_URL`       | Yes      | Base origin of the standalone media service (e.g. `https://media.moeblue.top`).             |
| `MEDIA_SERVICE_TOKEN`     | Yes      | Blog server Bearer token issued by the standalone media console.                            |
| `MEDIA_TRANSFORM_ENABLED` | No       | Set to `true` to rewrite allowlisted static images via Cloudflare Image Transformations.    |
| `MEDIA_PUBLIC_BASE_URL`   | No       | Public read origin of the media bucket (e.g. `https://pic.moeblue.top`) for the allowlist. |

The blog and article editor remain usable without `MEDIA_SERVICE_URL` / `MEDIA_SERVICE_TOKEN`, while admin media uploads and sync return `MEDIA_SERVICE_UNAVAILABLE`.

## Standalone media service & ecosystem (`apps/media` & `packages/`)

- **Media console (`apps/media`)**: See [apps/media/README.md](./apps/media/README.md). Features the Studio Light-table gallery/lightbox UI, global drag-and-drop & paste 50 MiB uploads, trash lifecycle, API token management, MCP endpoint, and Cloudflare `cf` CLI deployment.
- **PicGo Desktop / CLI plugin (`packages/picgo-plugin-moeblue-media`)**: See [packages/picgo-plugin-moeblue-media/README.md](./packages/picgo-plugin-moeblue-media/README.md). Zero runtime dependencies, supports PicGo Desktop ≥ 2.3.1 / PicGo-Core ≥ 1.5.0 (Node ≥ 16.9) with 50 MiB session uploads and optional gallery-remove trash sync.
- **Shared client (`packages/media-client`)**: Shared DTO types, validation, and upload scheduler used across the blog, Worker, and CLI.

## Bootstrap administrator

After applying migrations, open `/admin/login` and sign in with the `ADMIN_EMAIL` and `ADMIN_PASSWORD` configured in `.env`. The application creates the `ADMIN` user after the first successful credential check. Change the password from the account page after the initial login, and rotate the bootstrap password in the deployment environment to avoid accidental reuse.

Regular users can register at `/register`. The bootstrap administrator email is reserved and cannot be claimed through regular registration.

## Importing articles

Articles can be created and edited in the administration console. A bulk import script is also available. It reads `content/article-seeds/` first, falls back to `content/articles/`, and creates or updates articles by `slug`:

```bash
pnpm articles:import
```

Each `.mdx` file must contain the following frontmatter:

```mdx
---
title: Example article
desc: A short article summary
date: 2026-08-05
tags:
  - Astro
category: Engineering
cover: ""
draft: true
slug: example-post
---

Article body.
```

`content/` is ignored by Git by default and is suitable for local import sources. Published article data is stored in PostgreSQL.

## Commands

| Command                                            | Purpose                                                   |
| -------------------------------------------------- | --------------------------------------------------------- |
| `pnpm dev`                                         | Start the blog development server.                        |
| `pnpm build`                                       | Create a production blog build.                           |
| `pnpm start`                                       | Start the local production server.                        |
| `pnpm test` / `pnpm test:all`                      | Run blog tests / all workspace test suites.               |
| `pnpm lint` / `pnpm lint:all`                      | Run blog ESLint / all workspace lint & type checks.       |
| `pnpm typecheck` / `pnpm typecheck:all`            | Run blog typecheck / all workspace typechecks.            |
| `pnpm prisma generate`                             | Generate Prisma Client.                                   |
| `pnpm prisma migrate dev`                          | Create and apply development migrations.                  |
| `pnpm prisma studio`                               | Open Prisma Studio.                                       |
| `pnpm articles:import`                             | Import articles from local MDX files.                     |
| `pnpm media:sync-references`                       | Rebuild media reference indexes for all stored articles.  |
| `pnpm --filter @level-insouciant/media dev`        | Start local standalone media service with `cf dev`.       |
| `pnpm --filter @level-insouciant/media run deploy` | Deploy standalone media Worker with `cf deploy`.          |
| `pnpm --filter picgo-plugin-moeblue-media build`   | Build the dedicated PicGo Desktop / CLI plugin.           |
| `docker compose run --rm migrate`                  | Reapply committed migrations in Docker.                   |

## Project structure

```text
src/
├── pages/        Astro SSR pages, API endpoints, and metadata routes
├── layouts/      HTML document, SEO, and assets
├── views/        React page views and interactive islands
├── server/       Server loaders, operations, and HTTP handlers
├── actions/      Astro Actions form entrypoints
├── components/   Blog, administration, and shared UI components
├── config/       Site-level constants
├── hooks/        Shared React Hooks
├── lib/          Authentication, content, database, media, and SEO logic
├── styles/       Styling helpers
└── types/        Shared TypeScript types
apps/
└── media/        Standalone media service (Cloudflare Workers + R2 + D1 + Studio Light-table)
packages/
├── media-client/               Shared media client, validation, and upload scheduler
└── picgo-plugin-moeblue-media/ Dedicated PicGo Desktop / CLI uploader plugin
prisma/           Data model and versioned migrations
scripts/          Content import, media reference sync, and maintenance scripts
docker/           Container entrypoint and database URL utilities
public/           Static assets
content/          Local article import sources (ignored by Git by default)
```

## Data and upgrades

- PostgreSQL is the persistent source of truth for articles, users, comments, engagement, and site settings. Cloudflare D1 (owned by `apps/media`) is the authoritative media store, while PostgreSQL holds synced projections and article reference links.
- Cloudflare R2 (via `apps/media`) stores uploaded media files; the database stores metadata and public URLs.
- **Production deployment and rollback follow [DEPLOYMENT.md](DEPLOYMENT.md)** (the `docs/` directory is git-ignored and does not hold authoritative runbooks).
- The production blog runs on VPS `int21-us` (Cloudflare WARP Mesh address `10.250.0.2`, user `edward`) in `/opt/level-insouciant-astro`, using Compose project `level-insouciant-astro`. `/home/edward/workspace/level-insouciant` is a symlink to this directory.
- On the production host, `compose.yaml` intentionally puts `migrate` behind the `migrate` profile and omits `depends_on`: code-only releases build and recreate `web` directly. **When new migrations are present, build the `migrate` target and run `run --rm migrate` explicitly**—never reuse a stale `:local` migration image.
- Back up PostgreSQL before production upgrades. Store `.env` backups under `/home/edward/backups/level-insouciant/` (`700`/`600` permissions), never inside the checkout.
- Keep only the currently running image and one rollback image; remove stale tags with `docker rmi` once obsolete.
