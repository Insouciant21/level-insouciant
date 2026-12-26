# Level Insouciant

[English](./README.en.md)

Level Insouciant 是一个基于 Astro 和 PostgreSQL 的自托管小型博客 CMS。它同时提供面向读者的响应式博客和面向维护者的管理后台，适合作为个人博客直接部署，也可以作为内容型网站的二次开发基础。

在线演示：[blog.moeblue.top](https://blog.moeblue.top)

## 功能

- 使用 Markdown/MDX 编写文章，支持 GFM、数学公式、代码高亮和文章目录。
- 文章草稿、分类、标签、全文搜索、修订历史和封面管理。
- 响应式首页、归档、文章、分类、标签、搜索和关于页面。
- 自动生成 Sitemap、RSS、robots.txt 和 Open Graph 图片。
- 用户注册与登录、个人资料、评论与回复、点赞和阅读统计。
- 管理后台提供文章、评论、标签、媒体、统计和站点设置管理。
- 媒体文件支持本地直连对象存储（阿里云 OSS、腾讯云 COS、Cloudflare R2），也支持接入独立图床服务（`apps/media`，基于 Cloudflare Workers + R2 + D1 + Access），具备受保护永久删除、文章引用清理与 CDN 精确缓存清除能力。
- 配套 Studio Light-table 独立图床管理台、AI Agent MCP 端点、Typora CLI 脚本以及 PicGo 桌面版 / CLI 专属插件（`packages/picgo-plugin-moeblue-media`）。
- 支持通过 Docker Compose 部署，并在 Web 服务启动前自动执行 Prisma 迁移。

## 技术栈

- **主站博客**：Astro 7 SSR + Node adapter、React 19、TypeScript、Tailwind CSS 4、Radix UI、Motion、Tiptap、CodeMirror、MDX、PostgreSQL、Prisma 7、Auth.js Core
- **独立图床 (`apps/media`)**：Cloudflare Workers、R2、D1、Cloudflare Access、Hono、React 19、`@base-ui/react`、Tailwind CSS 4、`cf` CLI 1.4、`@cloudflare/vite-plugin` 2.2
- **工具链与测试**：pnpm 11 Monorepo、Vitest、Testing Library、ESLint、Docker Compose

## 快速开始

你可以使用 Docker Compose 直接部署，也可以在本机运行开发环境。两种方式都需要 PostgreSQL。

### 本地开发

要求 Node.js 24、pnpm 11 和可访问的 PostgreSQL 数据库。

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

开发服务器默认运行在 <http://localhost:4321>。本地开发时请将 `SITE_URL` 设置为实际访问地址。

## 环境变量

`.env.example` 提供了不含真实凭据的配置模板。`.env` 已被 Git 忽略，不要提交任何密码、访问密钥或生产地址中的敏感参数。

### 应用与认证

| 变量                     | 必需 | 说明                                                                                |
| ------------------------ | ---- | ----------------------------------------------------------------------------------- |
| `DATABASE_URL`           | 是   | PostgreSQL 连接地址，应用运行和默认迁移连接使用。                                   |
| `DIRECT_URL`             | 否   | 迁移专用直连地址，适用于运行时使用连接池地址的数据库服务。                          |
| `SITE_URL`               | 是   | 对外访问的完整站点地址，用于 SEO；修改后重启服务。                                 |
| `AUTH_SECRET`            | 是   | Auth.js 用于保护会话和令牌的随机密钥。                                              |
| `ADMIN_EMAIL`            | 是   | 初始管理员邮箱。                                                                    |
| `ADMIN_PASSWORD`         | 是   | 初始管理员密码。首次使用这组凭据登录时创建管理员。                                  |
| `DATABASE_HOST_OVERRIDE` | 否   | 容器运行时替换 `DATABASE_URL` 主机；Compose 已设置为 `postgresql`。                 |
| `DATABASE_NAME_OVERRIDE` | 否   | 容器运行时替换数据库名；Compose 已设置为 `level-insouciant`。                       |

`ADMIN_EMAIL` 和 `ADMIN_PASSWORD` 只用于按需创建初始管理员：当数据库中不存在该邮箱，并且首次登录提交的凭据与环境变量一致时，系统创建管理员账号。账号创建后，修改环境变量不会修改数据库中的现有密码；请在后台账号页面维护账号信息。

### 媒体存储

博客支持两种媒体后端模式（通过 `MEDIA_BACKEND` 切换）：

1. **远程独立图床模式（推荐，`MEDIA_BACKEND="remote"`）**：对接仓库内 `apps/media`（Cloudflare Workers + R2 + D1 + Access），博客本地通过 `/api/v1/changes` 增量同步资产投影，并支持受保护永久删除（联动文章引用清理 + Cloudflare Zone CDN 精确缓存清除）。

| 变量                  | 必需 | 说明                                                             |
| --------------------- | ---- | ---------------------------------------------------------------- |
| `MEDIA_BACKEND`       | 是   | 设为 `remote` 启用独立图床服务模式（默认为 `local`）。           |
| `MEDIA_SERVICE_URL`   | 是   | 独立图床服务根地址，例如 `https://media.moeblue.top`。           |
| `MEDIA_SERVICE_TOKEN` | 是   | 独立图床签发的博客服务端 Bearer Token。                          |

2. **直连对象存储模式（默认，`MEDIA_BACKEND="local"`）**：设置 `MEDIA_STORAGE_PROVIDER` 为 `oss`、`cos` 或 `r2`，并填写对应的一组变量。未配置媒体存储时，博客和文章管理仍可运行，但后台上传图片会失败并显示配置提示。

| 提供商        | 变量                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 阿里云 OSS    | `OSS_REGION`、`OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_PUBLIC_BASE_URL`；`OSS_ENDPOINT` 可选。 |
| 腾讯云 COS    | `COS_REGION`、`COS_BUCKET`、`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_PUBLIC_BASE_URL`。                                 |
| Cloudflare R2 | `R2_ACCOUNT_ID`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_PUBLIC_BASE_URL`；`R2_ENDPOINT` 可选。   |

`*_PUBLIC_BASE_URL` 应指向能够公开读取文件的域名，末尾斜杠可省略。

## 独立图床与生态（`apps/media` & `packages/`）

- **独立图床管理台**：见 [apps/media/README.md](./apps/media/README.md)，提供 Studio Light-table 画廊与灯箱、全局拖拽/粘贴 50 MiB 会话直传、回收站、API Token 签发、MCP 端点与接入指南，使用 Cloudflare `cf` CLI 开发部署。
- **PicGo 桌面版 / CLI 专属插件**：见 [packages/picgo-plugin-moeblue-media/README.md](./packages/picgo-plugin-moeblue-media/README.md)，零运行时依赖，支持 PicGo 桌面版 ≥ 2.3.1 / PicGo-Core ≥ 1.5.0（Node ≥ 16.9）的 50 MiB 会话直传与可选相册删图同步回收站。
- **共享客户端包**：`packages/media-client/` 提供博客服务端、Worker 与 CLI 共用的类型定义、URL/文件校验与上传调度器。

## 初始管理员

完成数据库迁移后访问 `/admin/login`，使用 `.env` 中的 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD` 登录。首次成功验证时系统会创建 `ADMIN` 用户。完成首次登录后建议立即在后台修改密码，并同步更换部署环境中的引导密码，避免旧凭据再次被误用。

普通用户可以从 `/register` 注册；初始管理员邮箱被保留，不能通过普通注册流程占用。

## 自用 Agent

管理员可以在 `/admin/account` 创建个人 Agent 令牌。令牌只显示一次，服务端只保存摘要；权限分为只读、读写草稿和可发布，令牌也可以在同一页面撤销。MCP 服务不使用浏览器会话，令牌通过 HTTPS `Authorization: Bearer ...` 请求头发送。

在支持 Streamable HTTP 的客户端中新增 MCP 服务，URL 填 `https://你的博客域名/mcp`。认证方式选 Bearer Token，填入上面签发的令牌；若客户端要求配置请求头，则填写 `Authorization: Bearer <令牌>`。无需在客户端安装 Node.js 或下载脚本。生产环境使用 HTTPS，反向代理需保留 `Authorization`。不要把令牌写入 URL 或提交到版本库。

先列出工具，再用 `list_articles` 读取文章验证权限。该端点逐请求鉴权，不需要 Cookie 或会话 ID；仅支持 POST，在浏览器地址栏打开返回 405 是正常的。本方案不提供 OAuth 登录，也不是旧版独立 SSE 端点。

MCP 提供 `list_articles`、`list_tags`、`get_article`、`create_draft`、`edit_article`、`publish_article` 和 `unpublish_article` 工具。修改文章时必须传入上一次读取或写入返回的 `version`；版本发生变化时服务端返回冲突，避免 Agent 覆盖人工修改。Agent 正文支持完整的 Markdown/MDX。新增数据库迁移后，先运行 `pnpm prisma migrate dev` 或部署时使用 Compose 迁移服务。

## 文章导入

后台可以直接创建和编辑文章。项目还提供批量导入脚本，它优先读取 `content/article-seeds/`，不存在时读取 `content/articles/`，并按照 `slug` 更新或创建文章：

```bash
pnpm articles:import
```

每个 `.mdx` 文件需要包含以下 frontmatter：

```mdx
---
title: 示例文章
desc: 文章摘要
date: 2026-08-05
tags:
  - Astro
category: 技术
cover: ""
draft: true
slug: example-post
---

文章正文。
```

`content/` 默认被 Git 忽略，适合保存本机导入源文件；正式文章数据存储在 PostgreSQL 中。

## 常用命令

| 命令                                             | 用途                                               |
| ------------------------------------------------ | -------------------------------------------------- |
| `pnpm dev`                                       | 启动博客开发服务器。                               |
| `pnpm build`                                     | 创建博客生产构建。                                 |
| `pnpm start`                                     | 启动本机生产服务器。                               |
| `pnpm test` / `pnpm test:all`                    | 运行博客测试 / 全仓所有工作区测试。                |
| `pnpm lint` / `pnpm lint:all`                    | 运行博客 ESLint / 全仓代码与类型检查。             |
| `pnpm typecheck` / `pnpm typecheck:all`          | 运行博客类型检查 / 全仓所有工作区类型检查。        |
| `pnpm prisma generate`                           | 生成 Prisma Client。                               |
| `pnpm prisma migrate dev`                        | 创建并应用开发迁移。                               |
| `pnpm prisma studio`                             | 打开 Prisma Studio。                               |
| `pnpm articles:import`                           | 从本地 MDX 文件导入文章。                          |
| `pnpm media:sync-references`                     | 全量重建存量文章的媒体引用索引。                   |
| `pnpm --filter @level-insouciant/media dev`      | 使用 `cf dev` 启动独立图床本地开发环境。           |
| `pnpm --filter @level-insouciant/media run deploy` | 使用 `cf deploy` 部署独立图床生产 Worker。       |
| `pnpm --filter picgo-plugin-moeblue-media build` | 构建 PicGo 桌面版 / CLI 专属插件产物。             |
| `docker compose run --rm migrate`                | 在 Docker 环境中重新执行已提交的迁移。             |

## 项目结构

```text
src/
├── pages/        Astro SSR 页面、API 和元数据路由
├── layouts/      HTML 布局、SEO 与静态资源
├── views/        React 页面视图及交互岛
├── server/       服务端加载器、业务操作和 HTTP 处理
├── actions/      Astro Actions 表单入口
├── components/   博客、后台和通用 UI 组件
├── config/       站点级常量
├── hooks/        React Hooks
├── lib/          认证、内容、数据库、媒体和 SEO 逻辑
├── styles/       样式辅助模块
└── types/        共享 TypeScript 类型
apps/
└── media/        独立图床服务（Cloudflare Workers + R2 + D1 + Studio Light-table）
packages/
├── media-client/              共享媒体客户端、校验与上传调度器
└── picgo-plugin-moeblue-media/ PicGo 桌面版 / CLI 专属上传插件
prisma/           数据模型和版本化迁移
scripts/          内容导入、媒体引用重建与维护脚本
docker/           容器入口和数据库地址转换工具
public/           静态资源
content/          本地文章导入源文件（默认不纳入 Git）
```

## 数据与升级

- PostgreSQL 是文章、用户、评论、互动和站点配置的唯一持久数据源；媒体元数据在 `MEDIA_BACKEND=local` 下由 PostgreSQL 保存，在 `MEDIA_BACKEND=remote` 下以独立图床 Cloudflare D1 为权威源、PostgreSQL 保存增量同步投影与文章引用关系。
- 对象存储（或独立图床 R2）保存上传的媒体文件；数据库只保存文件信息和公开 URL。
- 更新生产环境前请同时备份 PostgreSQL 和对象存储。
- `docker compose up --build -d` 会先运行 `prisma migrate deploy`，迁移失败时 Web 服务不会启动。
- 如果更换数据库容器名称、网络或数据库名，请同步调整 `compose.yaml` 中的网络与覆盖变量。

## Astro 运行架构

Node adapter 以 SSR 模式运行，入口为 `dist/server/entry.mjs`。文章正文在服务器编译 MDX，表格、公式和代码高亮直接输出 HTML；可信作者的 MDX 编译结果、最终正文 HTML 和目录数据均使用有容量限制的内存缓存。目录、阅读进度和评论使用独立 React 岛。编辑器、媒体库及账户页面保留完整 React 交互，各自提供 Query/Message 上下文。

公开页面使用 Astro ClientRouter；后台使用完整页面导航。文章、用户、修订记录与 API URL 保持不变。登录使用 Auth.js Core 和新的会话 Cookie，升级后需要重新登录一次。数据库读缓存仅在单次请求内有效；可信作者的 MDX 编译结果采用有容量限制的内存缓存。

生产环境为未登录访客缓存公开页面 HTML，保留首次请求的流式输出。进程缓存有效期为 60 秒，最多保存 64 页、总计 16 MiB，文章总览页最多 4 MiB，其余单页最多 2 MiB。同一地址的并发访问最多等待 500 毫秒，只有完整且可共享的响应才会被复用。创建和保存纯草稿保留已有缓存。公开文章、标签、站点设置及媒体引用变更会清空缓存。登录访问、其他 Cookie（访客统计 Cookie 除外）、查询参数、后台和 API 跳过缓存。动态 HTML 与 API 默认 `private, no-store`；RSS、sitemap、robots 和 OG 图片由路由声明公共缓存。响应头 `X-Page-Cache: HIT/MISS` 可用于检查命中，设置 `PUBLIC_PAGE_CACHE=0` 可关闭缓存。直接 SQL 或导入脚本修改的数据最多等待 60 秒生效；进程重启会清空缓存，多实例部署需要共享失效机制。

反向代理需传递真实 Host 和 HTTPS 协议。`astro.config.mjs` 的 `security.allowedDomains` 应包含部署域名，以允许可信代理的转发头。写请求要求匹配的 `Origin`，图片上传上限仍为 50 MB。健康检查为 `/api/health`。

## 性能验证

在本地生产模式服务上设置 `PERF_LOG=1` 可启用逐请求 JSON 日志。默认关闭。日志中的 `route` 为路由模板，不记录用户标识、查询参数、SQL 或正文。可按 `cache` 汇总命中、合并等待、超限及绕过原因。

- `ms` 覆盖中间件处理至响应流结束，包含下游读取等待。`stages.render` 统计取得响应前的处理时间，`stages.mdx` 只统计实际执行的正文渲染。
- `stages.db` 汇总 Prisma 查询事件的次数及耗时。并行查询耗时之和可能超过请求时间。内存字段 `rss`、`heapUsed` 和 `external` 是进程级字节数。
- 使用 `node scripts/validation/web-vitals.mjs http://127.0.0.1:4322/` 测量本地页面。脚本通过 Playwright 的 Chromium 注入开发依赖 `web-vitals`，在两种视口执行键盘操作，输出 LCP、INP、CLS、TTFB、HTML 字节数和 DOM 节点数。时间单位为毫秒，缺失指标为 `null`。使用隔离数据库，因为进入文章互动区可能记录浏览。实验室样本不能代表线上用户分位数。
