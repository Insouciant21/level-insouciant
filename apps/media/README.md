# Standalone Media Service (`apps/media`)

独立图床服务基于 **Cloudflare Workers + R2 + D1 + Cloudflare Access** 构建，支持独立管理台、博客直传、PicGo / Typora CLI 以及 AI Agent MCP 接入，并保持公网图片域名 `https://pic.moeblue.top` 不变。

## 架构概览

- **公开图片 CDN**：`https://pic.moeblue.top` 直接由 R2 Bucket `insouciant21-pic` 提供只读访问（不经过 Worker，不消耗 Worker 请求配额）。
- **独立图床 Worker**：`https://media.moeblue.top`（`apps/media`，Worker 名 `level-insouciant-media`，D1 库 `level-insouciant-media`）。
  - `/` 与 `/admin-api/*`：受 Cloudflare Access Zero Trust 保护，Worker 校验 `Cf-Access-Jwt-Assertion` RS256 签名、`aud`、`iss` 与 `ADMIN_EMAILS`。
  - `/api/v1/*` 与 `/mcp`：Cloudflare Access 配置 Bypass，由 Worker 强制校验 Bearer API Token（SHA-256 摘要 + Scope）或短期 `uploadToken`。
- **博客本地投影**：博客（`https://blog.moeblue.top`）在 `MEDIA_BACKEND=remote` 下通过 `/api/v1/changes` 增量同步到 PostgreSQL `MediaAsset`，保留关联文章、未解析引用（`UnresolvedMediaReference`）和受保护永久删除能力。

## Worker 环境变量与 Secrets

| 名称 | 类型 | 说明 |
|---|---|---|
| `PUBLIC_BASE_URL` | Var | `https://pic.moeblue.top` |
| `PURGE_POLICY` | Var | 生产为 `protected`（仅允许 `PROTECTED_PURGE_TOKEN_IDS` 执行永久删除），独立部署可设 `standalone` |
| `CF_ACCESS_TEAM_DOMAIN` | Var | `insouciant21.cloudflareaccess.com` |
| `ADMIN_EMAILS` | Var | 管理员邮箱白名单（逗号分隔） |
| `CF_ACCESS_AUD` | Secret | `media.moeblue.top` Access Application 的 AUD |
| `PROTECTED_PURGE_TOKEN_IDS` | Secret | 允许在 `protected` 模式下执行 `/purge` 的博客专用 Token ID |
| `CF_ZONE_ID` | Secret（可选） | `moeblue.top` 的 Zone ID，启用永久删除后精确 URL CDN 缓存清除 |
| `CF_CACHE_PURGE_TOKEN` | Secret（可选） | 仅含 `Zone.Cache Purge` 权限的 Cloudflare API Token |

## 生产切流与旧 R2 写凭据收缩清单

1. **前置确认**：
   - D1 迁移 `0001_init.sql`、`0002_leases.sql` 已应用。
   - 使用 `apps/media/scripts/migrate-from-pg.mjs` 生成幂等回填 SQL 并导入生产 D1。
   - 使用 `apps/media/scripts/reconcile-pg-d1.mjs --check-http` 验证 PG、D1 与 `https://pic.moeblue.top` 逐项一致。
2. **博客切流**：
   - 在博客宿主机运行 Prisma 迁移 `20261225_remote_media_projection`。
   - 在博客 `.env` 中设置 `MEDIA_BACKEND="remote"`、`MEDIA_SERVICE_URL="https://media.moeblue.top"`、`MEDIA_SERVICE_TOKEN="<blog-server-prod token>"` 并重建 `web` 容器。
3. **验证与收缩旧 R2 写凭据（观察稳定后执行）**：
   - 确认博客后台上传、改名、回收站、恢复、受保护彻底删除及文章引用同步全部正常，确认 `https://pic.moeblue.top` 原有链接 200 可访问。
   - 从博客生产 `.env` 移除 `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（保留备份 `.env.bak` 至回滚窗口结束）。
   - 在 Cloudflare Dashboard → R2 → Manage R2 API Tokens 中吊销旧的博客直连 R2 写 Token。
