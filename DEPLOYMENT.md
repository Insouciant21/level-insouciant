# 生产部署与回滚手册

本文件是博客主站生产环境的唯一权威运维说明，纳入 Git 版本控制。
仓库中的 `docs/` 目录已在 `.gitignore` 中忽略，不要依赖其中未跟踪的本地笔记判断线上状态。

## 线上拓扑

- 线上地址：`https://blog.moeblue.top`
- 生产主机：`int21-us`（GreenCloud VPS，公网 IPv4 `173.249.205.178`）
- SSH 登录：用户 `edward`，通过 Cloudflare WARP Mesh 地址 `10.250.0.2` 访问（端口 22 仅对 Mesh 开放）。
  - 主机名别名 `edward@int21` 在部分机器上不会解析，建议直接使用 `edward@10.250.0.2`。
  - 若在 NAT 模式的 WSL2 中操作，Windows 主机的 WARP 隧道默认不暴露给 WSL；可在 Windows 侧开启 WARP（Include 分流仅覆盖 `10.250.0.0/24`）后通过 Windows 的 `ssh.exe` 执行命令。
- 生产目录：`/opt/level-insouciant-astro`（属主 `edward:edward`）。
  - `/home/edward/workspace/level-insouciant` 是指向 `/opt/level-insouciant-astro` 的软链接（2026-11-27 建立），两个路径指向**同一个目录**，不存在两份独立源码。运维时统一使用 `/opt/level-insouciant-astro`。
- 运行组件：
  - Compose 项目名：`level-insouciant-astro`
  - 应用容器：`level-insouciant-astro`（Compose `web` 服务），监听 `127.0.0.1:21546 -> 3000`
  - 反向代理：1Panel OpenResty 将 `blog.moeblue.top` 转发到 `127.0.0.1:21546`
  - 共享网络：外部 Docker 网络 `1panel-network`
  - 数据库：同一台 VPS 上的 PostgreSQL 18 容器 `postgresql`（Compose 项目 `postgresql`，配置目录 `/opt/postgresql`），通过 `1panel-network` 连接；生产 `.env` 由 `compose.yaml` 覆盖 `DATABASE_HOST_OVERRIDE=postgresql` 和 `DATABASE_NAME_OVERRIDE=level-insouciant`。
  - 图床：独立的 Cloudflare Worker `apps/media`（`media.moeblue.top`，R2 + D1），**不在本 VPS 上运行**。博客通过 `MEDIA_SERVICE_URL` 与 `MEDIA_SERVICE_TOKEN` 调用它。

## `.env` 关键配置

生产配置保存在 `/opt/level-insouciant-astro/.env`（权限 `600`）。核心键名：

- 身份与密钥：`AUTH_SECRET`、`ADMIN_EMAIL`、`ADMIN_PASSWORD`（首次登录创建管理员后应立即在后台修改密码，并轮换 `.env` 中的引导密码）
- 数据库：`DATABASE_URL`、`DIRECT_URL`（可选）
- 站点与 Compose：`SITE_URL`（生产为 `https://blog.moeblue.top`）、`COMPOSE_PROJECT_NAME=level-insouciant-astro`、`BLOG_CONTAINER_NAME=level-insouciant-astro`、`BLOG_HTTP_PORT=21546`、`BLOG_IMAGE`
- 远程图床：`MEDIA_SERVICE_URL`、`MEDIA_SERVICE_TOKEN`、`MEDIA_PUBLIC_BASE_URL`、`MEDIA_TRANSFORM_ENABLED`
- 可选：`PUBLIC_PAGE_CACHE`（默认开启 60 秒进程内匿名 HTML 缓存）、`PERF_LOG`

注意：

- 本地直连 OSS/COS/R2 的旧凭据（`OSS_*`、`COS_*`、`R2_*`、`MEDIA_BACKEND`、`MEDIA_STORAGE_PROVIDER`）以及 `NEXT_PUBLIC_SITE_URL` 已于 2026-12-27 从生产 `.env` 移除，不要再加回。
- **不要在仓库目录里遗留 `.env.bak-*` 文件**。如需备份 `.env`，统一放到 `/home/edward/backups/level-insouciant/`（目录权限 `700`，文件权限 `600`）并带时间戳命名，同时记录 SHA-256 清单。
- `.dockerignore` 已通过 `.env*`（放行 `!.env.example`）阻止所有 `.env` 及备份进入 Docker 构建上下文。

### 已知的 `compose.yaml` 本地差异

生产目录 `/opt/level-insouciant-astro/compose.yaml` 保留了一处刻意的未提交本地修改（`git status` 会显示 `M compose.yaml`）：

    services:
      migrate:
        image: level-insouciant-migrate:local
        profiles:
          - migrate
      web:
        # 本地移除了 depends_on: migrate (condition: service_completed_successfully)
        ...

原因是让日常纯代码更新只重建 `web` 镜像，避免每次重启 Web 都强制构建 `migrate` 镜像、下载 Prisma 引擎并拉长停机窗口。
**因此在这台机器上执行普通 `docker compose up -d` 不会自动跑数据库迁移**；有新增 `prisma/migrations/` 时必须按下方“数据库迁移”章节显式执行。

## 标准发布流程（纯代码 / 无新迁移）

1. 在本机完成 PR 审查与合并（见 `pr-workflow`），确认 `main` 的合并提交 SHA（下文以 `$SHORT_SHA` 表示，如 `65d1f07`）。
2. 在 VPS 拉取代码并构建独立标签镜像（先不动线上容器）：

       cd /opt/level-insouciant-astro
       git fetch origin main
       git merge --ff-only origin/main   # 保留 compose.yaml 的本地改动
       NEW_SHA=$(git rev-parse --short HEAD)
       echo "$NEW_SHA"                   # 记录本次目标版本，用于失败回退

3. （仅当本次包含 `prisma/migrations/` 新迁移时）先备份数据库并执行迁移，见下一节。
4. 更新 `.env` 中的镜像标签并切换容器：

       # 先记下当前 BLOG_IMAGE 值作为回滚标签（不要在仓库目录留 .env.bak 文件）
       grep '^BLOG_IMAGE=' .env
       sed -i "s|^BLOG_IMAGE=.*|BLOG_IMAGE=level-insouciant:$NEW_SHA|" .env
       chmod 600 .env

       BLOG_IMAGE="level-insouciant:$NEW_SHA" docker compose -p level-insouciant-astro build web
       BLOG_IMAGE="level-insouciant:$NEW_SHA" docker compose -p level-insouciant-astro up -d --no-deps web

5. 等待健康检查通过，再跑公网验收：

       for i in $(seq 1 45); do
         status=$(docker inspect --format '{{.State.Health.Status}}' level-insouciant-astro 2>/dev/null || echo missing)
         [ "$status" = healthy ] && break
         [ "$status" = unhealthy ] && break
         sleep 2
       done
       echo "health=$status"
       curl --fail --silent --show-error --max-time 10 http://127.0.0.1:21546/api/health; echo
       docker inspect --format '{{.Config.Image}} | {{.State.Status}} | {{.State.Health.Status}}' level-insouciant-astro
       docker compose -p level-insouciant-astro config --images

   本地、公网验收清单：

   - `curl -fsS http://127.0.0.1:21546/api/health` → `{"status":"ok"}`
   - `https://blog.moeblue.top/api/health`、`/`、`/opengraph-image`、`/rss.xml`、`/admin/login` → HTTP `200`
   - `https://blog.moeblue.top/api/admin/media`（未登录）→ HTTP `401`
   - 若改动涉及独立图床或上传链路，再检查 `https://media.moeblue.top/api/v1/health` → HTTP `200`

## 数据库迁移

生产机 `sudo` 需要密码，PostgreSQL 运行在 Docker 容器 `postgresql` 中（生产用户 `insouciant21`，业务库 `level-insouciant`）。

注意：生产 `.env` 里的 `DATABASE_URL` **路径部分为空**，真实库名由 `compose.yaml` 的 `DATABASE_NAME_OVERRIDE=level-insouciant` 和 `docker/entrypoint.sh` 中的 `normalize-database-url.mjs` 补全。因此**不要直接从原始 `DATABASE_URL` 字符串截取库名去跑 `pg_dump`**（那样会回落到与用户名同名的默认库 `insouciant21`），应显式使用 `level-insouciant`（或 `DATABASE_NAME_OVERRIDE` 的值）。

1. **备份数据库**（在 `postgresql` 容器内执行，走本地 Unix socket 无需密码）：

       mkdir -p /home/edward/backups/level-insouciant && chmod 700 /home/edward/backups/level-insouciant
       STAMP=$(date -u +%Y%m%dT%H%M%SZ)
       PG_USER=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' postgresql | sed -n 's/^POSTGRES_USER=//p' | head -1)
       docker exec postgresql pg_dump -U "${PG_USER:-insouciant21}" -d level-insouciant -Fc \
         > "/home/edward/backups/level-insouciant/pre-migrate-$STAMP.dump"
       chmod 600 "/home/edward/backups/level-insouciant/pre-migrate-$STAMP.dump"
       test -s "/home/edward/backups/level-insouciant/pre-migrate-$STAMP.dump"
       docker exec -i postgresql pg_restore --list < "/home/edward/backups/level-insouciant/pre-migrate-$STAMP.dump" > /dev/null

（`pg_restore` 从宿主机文件重定向 stdin 时，**`docker exec` 必须带 `-i`**，否则容器内读不到任何字节。）

2. **构建并运行与本次代码匹配的迁移镜像**（`level-insouciant-migrate:local` 是固定标签，必须先重新 build，不能拿旧镜像直接 `run`）：

       cd /opt/level-insouciant-astro
       docker compose --profile migrate -p level-insouciant-astro build migrate
       docker compose --profile migrate -p level-insouciant-astro run --rm migrate

3. 迁移成功后再执行 `web` 的构建与 `up -d --no-deps web`。**严禁同时启动两个执行迁移的实例。**

## 回滚

只要旧镜像还在本地，回滚只需要切回旧标签（不要通过恢复数据库快照覆盖上线后的新文章或评论）：

1. 确认保留的旧镜像（如 `level-insouciant:<old_sha>`）存在；若已被清理，在对应 Git 提交上重新 `docker compose build web` 构建。
2. 在 `/opt/level-insouciant-astro` 执行：

       sed -i "s|^BLOG_IMAGE=.*|BLOG_IMAGE=level-insouciant:<old_sha>|" .env
       BLOG_IMAGE="level-insouciant:<old_sha>" docker compose -p level-insouciant-astro up -d --no-deps web

3. 重新等待 `healthy` 并执行健康检查。
4. 如果新版本执行过破坏性 schema 变更，回滚前先评估旧代码是否兼容新 schema；仅当明确需要回退数据库时才使用备份快照，且先停止新容器，避免并发写入。

## 镜像与磁盘维护

- 每次发布使用提交短 SHA 作为镜像标签（`level-insouciant:<short_sha>`），并在 `.env` 中持久化 `BLOG_IMAGE`，避免不同目录执行 Compose 时回退到默认的 `level-insouciant:local`。
- 镜像保留策略：保留**当前运行版本**和**上一个可回滚版本**即可；更早的旧标签、无容器引用的镜像应及时 `docker rmi` 清理。
- 清理旧镜像时不要顺手删除 `level-insouciant-migrate:local`（迁移镜像）或其他项目（如 `garmin-cn-syncer`）的镜像。
- Docker 构建缓存会随多次构建增长；清理缓存（如 `docker builder prune`）会影响后续构建速度，需单独评估后执行，不与旧镜像清理混为一谈。

## 独立图床 Worker 部署

独立图床代码位于 `apps/media`，部署目标为 Cloudflare Workers，不走 VPS Docker：

    pnpm --filter @level-insouciant/media run deploy
    curl --fail --silent --show-error https://media.moeblue.top/api/v1/health

详细的媒体迁移与数据对账流程见 [apps/media/README.md](apps/media/README.md)。

## 2026-12-28 环境核对记录

- 确认 `/home/edward/workspace/level-insouciant -> /opt/level-insouciant-astro` 软链接自 2026-11-27 起生效，两份路径为同一目录。
- 将生产目录中散落的 5 个 `.env.bak-*` 归档至 `/home/edward/backups/level-insouciant/env-backups-20261228T080036Z`（目录 `700`、文件 `600`，含 `manifest.txt` 记录 SHA-256 与字节数）。
- 删除 8 个无容器使用的旧镜像标签（`dca5c32`、`825a6e6`、`0785c7e`、`4d9daae`、`perf-9a97191`、`mcp-02fc6cd`、`mcp-ee3385f`、`perf-af9c2ad`），保留运行中的 `65d1f07`、回滚版本 `d51bbcb` 和 `level-insouciant-migrate:local`。根分区占用由 82%（剩余 11G）降至 72%（剩余 17G）。
- 本机与生产目录中原未被 Git 跟踪的 `docs/astro-deployment.md`（停留在 2026-10 首次迁移记录）替换为指向本文件的说明。
