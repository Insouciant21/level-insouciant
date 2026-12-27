# Standalone Media Service (`apps/media`)

独立图床服务基于 **Cloudflare Workers + R2 + D1 + Cloudflare Access** 构建，使用 **Cloudflare `cf` CLI 1.4 + `@cloudflare/vite-plugin` 2.2** 管理开发、构建与部署。前端为基于 **`@base-ui/react` + Tailwind CSS v4** 的 **Studio Light-table** 专业影像检视台，支持独立管理、博客直传、专属 PicGo 插件（`packages/picgo-plugin-moeblue-media`）、Typora CLI 以及 AI Agent MCP 接入，并保持公网图片域名 `https://pic.moeblue.top` 不变。

## 架构概览

- **公开图片 CDN**：`https://pic.moeblue.top` 直接由 R2 Bucket `insouciant21-pic` 提供只读访问（不经过 Worker，不消耗 Worker 请求配额）。
- **独立图床 Worker**：`https://media.moeblue.top`（`apps/media`，配置位于 `cloudflare.config.ts`，Worker 名 `level-insouciant-media`，D1 库 `level-insouciant-media`）。
  - `/` 与 `/admin-api/*`：受 Cloudflare Access Zero Trust 保护，Worker 校验 `Cf-Access-Jwt-Assertion` RS256 签名、`aud`、`iss` 与 `ADMIN_EMAILS`。管理台采用 Studio Light-table 界面（中性灰双主题、可折叠侧栏、网格/列表切换、批量多选操作、格式筛选与排序、存储概览、底部胶片条、4 底板透明检视器、自定义复制模板、外链转存 R2、可缩放灯箱、全局拖拽/粘贴上传与跨页上传 HUD）。
  - `/api/v1/*` 与 `/mcp`：Cloudflare Access 配置 Bypass，由 Worker 强制校验 Bearer API Token（SHA-256 摘要 + Scope）或短期 `uploadToken`。
- **博客本地投影**：博客（`https://blog.moeblue.top`）通过 `/api/v1/changes` 增量同步到 PostgreSQL `MediaAsset`，保留关联文章、未解析引用（`UnresolvedMediaReference`）和受保护永久删除能力。
- **客户端接入**：
  - **PicGo 桌面版（≥ 2.3.1） / PicGo-Core CLI（≥ 1.5.0）**：推荐使用仓库专属插件 [packages/picgo-plugin-moeblue-media](../../packages/picgo-plugin-moeblue-media/README.md)（支持 50 MiB 会话直传与可选相册删图同步回收站）；免构建备选为 `picgo-plugin-web-uploader`（`POST /api/v1/assets`，单文件上限 5 MB）。
  - **Typora / 命令行脚本**：[scripts/upload-cli.mjs](./scripts/upload-cli.mjs) 支持 50 MiB 会话直传与多图按序输出直链。

## 开发、构建与部署（Cloudflare `cf` CLI）

项目已完全从 Wrangler 迁移至 Cloudflare `cf` CLI 与类型化配置 [cloudflare.config.ts](./cloudflare.config.ts)（包含 `development`、`staging` / `test`、`production` 三种模式）。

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

# 5. 管理生产 Worker Secrets（示例）
pnpm --filter @level-insouciant/media exec cf workers secrets list --script-name level-insouciant-media
echo "$SECRET_VALUE" | pnpm --filter @level-insouciant/media exec cf workers secrets update <SECRET_NAME> --worker level-insouciant-media --type secret_text
```

## Worker 环境变量与 Secrets

| 名称 | 类型 | 说明 |
|---|---|---|
| `PUBLIC_BASE_URL` | Var | `https://pic.moeblue.top` |
| `IMAGE_TRANSFORMS_ENABLED` | Var | 生产为 `true`（配合 Zone WAF 白名单启用 `thumb` / `display` 两档 Cloudflare Image Transformations 变体） |
| `PURGE_POLICY` | Var | 生产为 `protected`（仅允许 `PROTECTED_PURGE_TOKEN_IDS` 执行永久删除），独立部署可设 `standalone` |
| `CF_ACCESS_TEAM_DOMAIN` | Var | `insouciant21.cloudflareaccess.com` |
| `ADMIN_EMAILS` | Var | 管理员邮箱白名单（逗号分隔） |
| `CF_ACCESS_AUD` | Secret | `media.moeblue.top` Access Application 的 AUD |
| `PROTECTED_PURGE_TOKEN_IDS` | Secret | 允许在 `protected` 模式下执行 `/purge` 的博客专用 Token ID |
| `CF_ZONE_ID` | Secret（可选） | `moeblue.top` 的 Zone ID，启用永久删除后精确 URL CDN 缓存清除 |
| `CF_CACHE_PURGE_TOKEN` | Secret（可选） | 仅含 `Zone.Cache Purge` 权限的 Cloudflare API Token |

## 生产切流与旧 R2 写凭据收缩清单

1. **前置数据库迁移（不停机预备）**：
   - 应用生产 D1 迁移 `0001_init.sql` 至 `0005_asset_sha256.sql`（通过 `pnpm --filter @level-insouciant/media d1:migrate:prod`）。
   - 在博客 PostgreSQL 应用 Prisma 迁移 `20261225_remote_media_projection`（确保 `MediaAssetStatus.TRASHED` 枚举与 `Article.mediaReferencesIncomplete` 列已就绪）。
   - 保持生产 Worker **暂不配置 `PROTECTED_PURGE_TOKEN_IDS`**（受保护永久删除处于禁用状态）。
   - （可选预热）可先运行一次 `apps/media/scripts/migrate-from-pg.mjs` 导入历史存量资产，以缩短维护切换窗口。
2. **暂停并排空旧版媒体写入端（切换窗口开始）**：
   - 停止旧版博客写入实例（或切入只读维护模式），确认全部旧版媒体上传、改名、删除与文章保存请求均已退出，避免最终资产快照之后仍有旧端写入造成漏迁。
3. **最终 PG → D1 资产快照、差异对齐与全量对账**：
   - 在旧写入端完全静止后，以 PostgreSQL 当前数据为准重新导出最终资产快照并同步至生产 D1（`apps/media/scripts/migrate-from-pg.mjs` 仅使用 `INSERT OR IGNORE` 补齐新增；若步骤 1 预热后发生过旧端改名、状态变更或删除，需先在 D1 对齐变更/删除差异后再验收）。
   - 执行 `apps/media/scripts/reconcile-pg-d1.mjs --check-http`（校验 `displayName`、`status`、`objectKey`、`publicUrl`、`mimeType`、`sizeBytes` 及远端多余记录），确认退出码为 `0` 且报告中 `missingInRemote = 0`、`mismatched = 0`、`extraInRemote = 0`、`httpFailures = 0`：
     - 若存在 `mismatched`（如预热后在旧端改名或状态变化），按 PG 最终值更新对应 D1 记录后重跑对账；
     - 若存在 `extraInRemote`（预热后在旧端已删除、但 D1 仍残留的记录），核实确属已删除资产后从 D1 清理（若独立图床中刻意预先上传了与博客无关的资产，仅在确认清单无误后显式使用 `--allow-extra-remote` 放行并逐条复核）。
4. **启动新版博客远程模式（永久删除仍保持禁用）**：
   - 将博客升级至本版本镜像，并在博客 `.env` 中设置 `MEDIA_SERVICE_URL="https://media.moeblue.top"`、`MEDIA_SERVICE_TOKEN="<blog-server-prod token>"` 启动 `web` 容器。
5. **执行新版存量文章引用重建并核对（开放永久删除前必须执行）**：
   - 旧版扫描器不会为字面量 JSX 图片标签（如 `<img src="..." />`、`<MdxBodyImage />`、`<source srcSet="..." />`）或引用式图片建立 `ArticleMediaReference`。在旧版写入全部退出并完成步骤 4 切换后，必须使用本版本脚本对存量文章执行一次全量引用重建。
   - 注意：生产精简镜像（`Dockerfile` 的 `runner` 阶段）**不包含 `scripts/` 目录**。请在具备完整仓库依赖并已执行 `pnpm prisma generate` 的环境（如宿主机仓库检出目录，或构建阶段临时容器）注入生产 `DATABASE_URL` 后执行：
     ```bash
     pnpm prisma generate && DATABASE_URL="<prod_database_url>" pnpm exec tsx scripts/sync-media-references.ts
     ```
   - 核对脚本以退出码 `0` 完成，并抽查 PostgreSQL 中 `ArticleMediaReference`、`UnresolvedMediaReference` 与 `Article."mediaReferencesIncomplete"` 计数符合预期；**若重建失败，继续保持永久删除禁用（不配置 `PROTECTED_PURGE_TOKEN_IDS`），排查修复并重建成功后再进入下一步。**
6. **开放受保护永久删除**：
   - 确认步骤 3 资产对账 0 差异且步骤 5 引用重建核对通过后，再在生产 Worker 配置 `PROTECTED_PURGE_TOKEN_IDS`（及可选 `CF_ZONE_ID`、`CF_CACHE_PURGE_TOKEN`）开放永久删除。
7. **验证与收缩旧 R2 写凭据（观察稳定后执行）**：
   - 确认博客后台上传、改名、回收站、恢复、受保护彻底删除及文章引用同步全部正常，确认 `https://pic.moeblue.top` 原有链接 200 可访问。
   - 从博客生产 `.env` 移除 `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（保留备份 `.env.bak` 至回滚窗口结束）。
   - 在 Cloudflare Dashboard → R2 → Manage R2 API Tokens 中吊销旧的博客直连 R2 写 Token。
