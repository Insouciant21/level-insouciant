# `picgo-plugin-moeblue-media`

Moeblue Media（`media.moeblue.top`）专属 **PicGo 桌面版（≥ 2.3.1） / PicGo-Core CLI（≥ 1.5.0）** 插件。

## 特性

- **50 MiB 上传会话直传，服务端流式写入 R2**：使用两步上传会话（`POST /api/v1/uploads` → `PUT /api/v1/uploads/:id`），突破 `web-uploader` 单步 Multipart 5 MB 限制。
- **零运行时依赖**：编译为纯 CommonJS，直接兼容 PicGo 桌面版 ≥ 2.3.1（Windows / macOS / Linux，Node ≥ 16.9），自动沿用 PicGo 代理配置，禁用不安全重定向。
- **剪贴板与魔数识别**：按文件二进制头自动识别 `JPG / PNG / WebP / GIF`，自动修正与真实类型冲突的扩展名并截断超长文件名。
- **批量上传故障隔离**：多图上传中途单张失败不会丢弃其余已成功上传的资产。
- **可选相册删图同步回收站**：开启「相册删图同步移入回收站」（需 Token 含 `assets:trash`）后，在 PicGo 相册删图会自动将对应服务来源的资产移入图床回收站（仅软删，保留 R2 原图与博客外链）。

## 安装方式

### 1. 构建插件产物

在仓库根目录执行（仓库通过根目录 package.json 的 packageManager 固定 pnpm 版本，构建环境需 Node ≥ 22.13；插件编译后的运行环境仅需 Node ≥ 16.9）：

```bash
pnpm --filter picgo-plugin-moeblue-media build
```

构建完成后会在 `packages/picgo-plugin-moeblue-media/` 下生成 `dist/index.js` 与 `dist/index.d.ts`。

### 2. PicGo 桌面版安装

> **前置条件**：PicGo 桌面版导入本地插件时会调用宿主机系统的 `npm install`，请确认宿主机已安装 Node.js 与 `npm`。

- **Windows 宿主机（代码在 WSL2 中）**：
  1. 将 `packages/picgo-plugin-moeblue-media/` 目录下的 `package.json`、`dist/` 与 `README.md` 复制到一个 Windows 持久目录（例如 `C:\Users\<你>\picgo-plugins\picgo-plugin-moeblue-media`，无需复制 `node_modules`）。
  2. 打开 **PicGo 桌面版 → 插件设置**，点击标题栏右侧的 **「导入本地插件」** 按钮，选择上述 Windows 目录。
  3. 重启 PicGo 桌面版。
- **macOS / Linux**：
  1. 打开 **PicGo 桌面版 → 插件设置**，点击标题栏右侧的 **「导入本地插件」** 按钮，直接选择 `packages/picgo-plugin-moeblue-media` 目录（注意本地安装为软链，请勿随意移动该目录）。
  2. 重启 PicGo 桌面版。

### 3. PicGo-Core CLI 安装（独立于桌面版配置目录）

```bash
picgo install /path/to/level-insouciant/packages/picgo-plugin-moeblue-media
```

## 图床配置

进入 **PicGo 桌面版 → 图床设置 → Moeblue Media**：

- **图床服务地址**：填写纯站点根域名，例如 `https://media.moeblue.top`（不含路径/查询参数；非本地调试须使用 `https://`）
- **API Token**：在 `https://media.moeblue.top` → **API Tokens** 签发（选「PicGo / Typora 上传端」预设仅含 `assets:upload` 即可；如需相册删图同步回收站，额外勾选 `assets:trash`）
- **相册删图同步移入回收站**：按需开启
- 点击 **确定** 并 **设为默认图床**。
