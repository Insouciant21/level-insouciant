# Standalone Media Service (`apps/media`)

独立图床服务基于 **Cloudflare Workers + R2 + D1 + Cloudflare Access** 构建，使用 **Cloudflare `cf` CLI 1.4 + `@cloudflare/vite-plugin` 2.2** 管理开发、构建与部署。前端为基于 **`@base-ui/react` + Tailwind CSS v4** 的 **Studio Light-table** 专业影像检视台，支持**多资产池隔离、跨池物理原图去重引用计数、服务端后台 GC 物理回收**、专属 PicGo 插件（`packages/picgo-plugin-moeblue-media`）、Typora CLI 以及 AI Agent MCP 接入，并保持公网图片域名 `https://pic.moeblue.top` 不变。

## 架构概览

- **公开图片 CDN**：`https://pic.moeblue.top` 直接由 R2 Bucket `insouciant21-pic` 提供只读访问（不经过 Worker，不消耗 Worker 请求配额）。
- **物理对象与资产池引用分离**：
  - `pools`：动态资产池表（内置 `default` / `picgo` / `blog`，支持管理台自由增删改）。每个池可设置为 `admin`（管理台可读写）或 `external`（外部系统托管，例如 `blog` 池，图床管理台仅只读浏览）。
  - `media_objects`：底层 R2 物理原图表（跨池按 SHA-256 共享唯一一份 R2 对象）。
  - `pool_assets`：`(object_id, pool)` 联合主键的池引用表，各自独立维护显示名称、回收站状态与版本号。
  - **服务端后台 GC**：任何客户端 Token 都不再拥有直接物理删除 R2 原图的权限。客户端只能通过 `POST /api/v1/assets/:id/unlink`（`assets:delete` 权限）释放自己所属池的引用；当某张物理原图在所有资产池的活跃/回收站引用数归零并超过宽限期（`GC_GRACE_SECONDS`）后，Worker Cron 后台 GC 原子确认零引用并执行 R2 物理删除与精确 URL CDN 缓存清除。
- **独立图床 Worker**：`https://media.moeblue.top`（`apps/media`，配置位于 `cloudflare.config.ts`，Worker 名 `level-insouciant-media`，D1 库 `level-insouciant-media`）。
  - `/` 与 `/admin-api/*`：受 Cloudflare Access Zero Trust 保护，Worker 校验 `Cf-Access-Jwt-Assertion` RS256 签名、`aud`、`iss` 与 `ADMIN_EMAILS`。管理台支持「全部原图」去重视图、按池筛选、动态建池、外部池只读保护、跨池引用检视器与按池签发 Token。
  - `/api/v1/*` 与 `/mcp`：Cloudflare Access 配置 Bypass，由 Worker 强制校验 Bearer API Token（SHA-256 摘要 + 绑定 `pool` + Scope）或短期 `uploadToken`。每个 Token 严格限定在自己绑定的单个资产池内读写、同步变更与释放引用。
- **博客本地投影**：博客（`https://blog.moeblue.top`）使用绑定 `blog` 池的 Token 通过 `/api/v1/changes` 仅增量同步 `blog` 池事件到 PostgreSQL `MediaAsset`。彻底删除时，博客服务端先完成全部关联文章/封面引用清理并确认本地零引用，再向图床发出 `/api/v1/assets/:id/unlink` 释放 `blog` 池引用（图床完全不感知文章概念）。
- **客户端接入**：
  - **PicGo 桌面版（≥ 2.3.1） / PicGo-Core CLI（≥ 1.5.0）**：推荐使用仓库专属插件 [packages/picgo-plugin-moeblue-media](../../packages/picgo-plugin-moeblue-media/README.md)（绑定 `picgo` 池，支持 50 MiB 会话直传与可选相册删图同步回收站）；免构建备选为 `picgo-plugin-web-uploader`（`POST /api/v1/assets`，单文件上限 5 MB）。
  - **Typora / 命令行脚本**：[scripts/upload-cli.mjs](./scripts/upload-cli.mjs) 支持 50 MiB 会话直传与多图按序输出直链。

## 开发、构建与部署（Cloudflare `cf` CLI）

项目使用 Cloudflare `cf` CLI 与类型化配置 [cloudflare.config.ts](./cloudflare.config.ts)（包含 `development`、`staging` / `test`、`production` 三种模式）。

```bash
# 1. 首次使用先登录 Cloudflare（或设置 CLOUDFLARE_API_TOKEN 环境变量）
pnpm --filter @level-insouciant/media exec cf auth login

# 2. 本地开发（初始化本地 D1 并启动 Worker + Vite SPA，默认 http://127.0.0.1:8787）
pnpm --filter @level-insouciant/media d1:migrate:local
pnpm --filter @level-insouciant/media dev

# 3. 校验与构建
pnpm --filter @level-insouciant/media lint
pnpm --filter @level-insouciant/media typecheck
pnpm --filter @level-insouciant/media test
pnpm --filter @level-insouciant/media build

# 4. 远端 D1 迁移与部署
pnpm --filter @level-insouciant/media d1:migrate:staging
pnpm --filter @level-insouciant/media run deploy:staging

pnpm --filter @level-insouciant/media d1:migrate:prod
pnpm --filter @level-insouciant/media run deploy

# 5. CLI 生成按池绑定的 API Token（或直接在网页管理台 API Tokens 面板签发）
node apps/media/scripts/create-token.mjs blog-server-prod blog --pool blog --json
node apps/media/scripts/create-token.mjs picgo-windows picgo --pool picgo --json

# 6. 管理生产 Worker Secrets（示例）
pnpm --filter @level-insouciant/media exec cf workers secrets list --script-name level-insouciant-media
echo "$SECRET_VALUE" | pnpm --filter @level-insouciant/media exec cf workers secrets update <SECRET_NAME> --worker level-insouciant-media --type secret_text
```

## Worker 环境变量与 Secrets

| 名称 | 类型 | 说明 |
|---|---|---|
| `PUBLIC_BASE_URL` | Var | `https://pic.moeblue.top` |
| `IMAGE_TRANSFORMS_ENABLED` | Var | 生产为 `true`（配合 Zone WAF 白名单启用 `thumb` / `display` 两档 Cloudflare Image Transformations 变体） |
| `GC_ENABLED` | Var | 后台零引用物理回收开关（默认 `true`；首次升级 `0006` 迁移与对账期间建议先设为 `false`，验收无误后再打开） |
| `GC_GRACE_SECONDS` | Var | 零引用对象进入后台物理回收前的宽限秒数（生产默认 `300` 秒） |
| `CF_ACCESS_TEAM_DOMAIN` | Var | `insouciant21.cloudflareaccess.com` |
| `ADMIN_EMAILS` | Var | 管理员邮箱白名单（逗号分隔） |
| `CF_ACCESS_AUD` | Secret | `media.moeblue.top` Access Application 的 AUD |
| `CF_ZONE_ID` | Secret（可选） | `moeblue.top` 的 Zone ID，启用后台 GC 清理 R2 原图后的精确 URL CDN 缓存清除 |
| `CF_CACHE_PURGE_TOKEN` | Secret（可选） | 仅含 `Zone.Cache Purge` 权限的 Cloudflare API Token |

## 生产多池化升级与安全灰度上线清单（`0006_pools_and_ref_gc.sql`）

1. **先关闭后台 GC 部署新版图床 Worker**：
   - 将生产配置中 `GC_ENABLED` 暂时设为 `"false"`（防止迁移核对完成前触发物理清理）。
   - 执行生产 D1 迁移：`pnpm --filter @level-insouciant/media d1:migrate:prod`（应用 `0006_pools_and_ref_gc.sql`，自动创建 `pools` / `media_objects` / `pool_assets`、迁移存量 Token 归属与 `assets:purge -> assets:delete`、回填存量资产与事件池归属）。
   - 部署新版图床 Worker：`pnpm --filter @level-insouciant/media run deploy`。
2. **核对存量池归属与 Token**：
   - 在生产 D1 抽查 `api_tokens`（确认 `blog-server-prod` 已绑定 `pool = 'blog'` 且含 `assets:delete`，`picgo-*` 已绑定 `pool = 'picgo'`）以及 `pool_assets`（确认博客存量资产归入 `blog` 池、PicGo 存量资产归入 `picgo` 池）。
   - 如有历史上传者与实际使用池不一致的资产，直接用 SQL 补齐对应 `pool_assets` 引用行。
3. **升级博客应用**：
   - 将博客容器升级至新版镜像（博客删除路径改为先本地清理全部文章引用、验证零引用后再调用 `POST /api/v1/assets/:id/unlink`）。
   - 验证博客后台媒体库列表、上传、改名、回收站、恢复、彻底移除以及图床管理台多池视图、`blog` 池只读保护、PicGo 上传/回收站同步均正常。
4. **开启后台 GC 并清理旧 Secret**：
   - 确认所有存量池引用核对无误后，将 `GC_ENABLED` 切回 `"true"` 并重新部署图床 Worker。
   - 可选：在 Cloudflare Worker Secrets 中移除已废弃的 `PROTECTED_PURGE_TOKEN_IDS`。
