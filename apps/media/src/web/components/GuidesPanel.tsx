import { useRef, useState } from "react"
import { Tabs } from "@base-ui/react/tabs"
import {
  Bot,
  Check,
  Copy,
  FileTerminal,
  ImageUp,
  Terminal,
} from "lucide-react"

import { copyToClipboard, useMediaQuery } from "../utils"
import { pushStudioToast } from "./StudioToast"

type GuideTab = "picgo" | "typora" | "mcp" | "curl"

function CodeBlock({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const preRef = useRef<HTMLPreElement | null>(null)

  async function handleCopy() {
    const ok = await copyToClipboard(code)
    if (ok) {
      setCopied(true)
      pushStudioToast({ title: `已复制 ${label}`, tone: "success" })
      setTimeout(() => setCopied(false), 1600)
    } else {
      if (preRef.current) {
        const range = document.createRange()
        range.selectNodeContents(preRef.current)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
      }
      pushStudioToast({
        title: "剪贴板写入失败",
        description: "已选中代码段，请按 Ctrl/⌘+C 手动复制。",
        tone: "error",
      })
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface-subtle">
      <div className="flex items-center justify-between border-b border-border px-3.5 py-2">
        <span className="font-mono text-[11px] font-medium text-muted">
          {label}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-border-strong bg-surface px-2.5 text-[11px] font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
        >
          {copied ? (
            <Check className="size-3 text-success" />
          ) : (
            <Copy className="size-3" />
          )}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre
        ref={preRef}
        className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-fg"
      >
        {code}
      </pre>
    </div>
  )
}

export function GuidesPanel() {
  const origin = window.location.origin
  const isLgUp = useMediaQuery("(min-width: 64rem)")
  const [tab, setTab] = useState<GuideTab>("picgo")

  const picgoPluginSteps = [
    "在仓库根目录运行 pnpm --filter picgo-plugin-moeblue-media build 构建插件产物（生成 dist/index.js）。",
    "Windows（WSL2）请将 package.json、dist/ 与 README.md 复制到持久目录后，在 PicGo 桌面版（≥ 2.3.1）→ 插件设置标题栏右侧点击「导入本地插件」选择该目录并重启（宿主机需有 npm）。",
    `在「API Tokens」选择绑定 picgo 池并签发 Token（仅上传选 PicGo 预设；如需删图同步回收站再勾选 assets:trash），在「图床设置 → Moeblue Media」填入服务地址 ${origin} 并设为默认图床。不同池之间完全隔离，不会误删博客池正在引用的图片。`,
  ]

  const picgoPluginBuildCmd = `# 1. 构建专属插件（支持 50 MiB 上传会话直传、服务端流式写入 R2）
pnpm --filter picgo-plugin-moeblue-media build

# 2. Windows 宿主机建议复制 package.json、dist/、README.md 到持久目录后导入
#    PicGo 桌面版（≥ 2.3.1，Node ≥ 16.9）→ 插件设置标题栏右侧「导入本地插件」
#    或 PicGo-Core CLI（≥ 1.5.0，Node ≥ 16.9，独立于桌面版配置）：
picgo install /path/to/packages/picgo-plugin-moeblue-media`

  const picgoWebUploaderJson = JSON.stringify(
    {
      url: `${origin}/api/v1/assets`,
      paramName: "file",
      jsonPath: "data.url",
      customHeader: JSON.stringify({
        Authorization: "Bearer <YOUR_PICGO_TOKEN>",
      }),
    },
    null,
    2
  )

  const typoraCmd = `MEDIA_SERVICE_URL="${origin}" MEDIA_SERVICE_TOKEN="<YOUR_TOKEN>" node /path/to/apps/media/scripts/upload-cli.mjs`

  const mcpConfig = JSON.stringify(
    {
      mcpServers: {
        moeblue_media: {
          type: "http",
          url: `${origin}/mcp`,
          headers: {
            Authorization: "Bearer <YOUR_AGENT_TOKEN>",
          },
        },
      },
    },
    null,
    2
  )

  const curlExample = `curl -X POST "${origin}/api/v1/assets" \\
  -H "Authorization: Bearer <YOUR_TOKEN>" \\
  -F "file=@./example.png"`

  const guides: Array<{
    id: GuideTab
    title: string
    subtitle: string
    icon: typeof ImageUp
    limitNote: string
    steps: string[]
    codeLabel: string
    code: string
    secondaryCodeLabel?: string
    secondaryCode?: string
  }> = [
    {
      id: "picgo",
      title: "PicGo 插件",
      subtitle: "专属插件（50 MiB 会话直传）",
      icon: ImageUp,
      limitNote:
        "推荐使用仓库专属插件 picgo-plugin-moeblue-media（PicGo 桌面版 ≥ 2.3.1 / PicGo-Core ≥ 1.5.0 / Node ≥ 16.9，支持 50 MiB 会话直传、服务端流式写 R2、魔数识别与可选删图同步回收站）；免构建备选为 picgo-plugin-web-uploader（单文件上限 5 MB）。",
      steps: picgoPluginSteps,
      codeLabel: "picgo-plugin-moeblue-media（构建与安装）",
      code: picgoPluginBuildCmd,
      secondaryCodeLabel: "备选：picgo-plugin-web-uploader（<= 5 MB 纯 JSON）",
      secondaryCode: picgoWebUploaderJson,
    },
    {
      id: "typora",
      title: "Typora / CLI",
      subtitle: "流式直传脚本（支持 50 MB）",
      icon: FileTerminal,
      limitNote: "支持最高 50 MB 流式上传与多图按原序输出直链，不经内存缓冲。",
      steps: [
        "签发绑定目标资产池、包含 assets:upload（或 uploads:delegate）权限的 Token。",
        "在 Typora → 偏好设置 → 图像 → 图像上传器中选择「Custom Command」，填入下方命令。",
        "点击「验证图片上传选项」，确认 stdout 正常输出公网图片 URL。",
      ],
      codeLabel: "typora-custom-command.sh",
      code: typoraCmd,
    },
    {
      id: "mcp",
      title: "AI Agent / MCP",
      subtitle: "Streamable HTTP MCP",
      icon: Bot,
      limitNote: "端点 /mcp 已在 Cloudflare Access 配置 Bypass，由 Bearer Token 鉴权。",
      steps: [
        "在「API Tokens」使用「AI Agent / MCP」预设并绑定所需资产池（如 default 或自定义池）签发 Token。",
        "将下方 MCP Server 配置写入客户端配置文件并替换 <YOUR_AGENT_TOKEN>。",
        "在对话中调用媒体库检索、上传或委托直传工具验证连通性；所有操作均严格限定在 Token 所属资产池内。",
      ],
      codeLabel: "mcp-servers.json",
      code: mcpConfig,
    },
    {
      id: "curl",
      title: "cURL 测试",
      subtitle: "命令行快速验证",
      icon: Terminal,
      limitNote:
        "Multipart 快捷接口单文件 <= 5 MB；仅接受 JPG / PNG / WebP / GIF。",
      steps: [
        "准备具备 assets:upload 权限的 Bearer Token。",
        "在终端执行下方命令上传测试图片。",
        "检查返回 JSON 中的 data.url，并在浏览器访问确认返回 HTTP 200。",
      ],
      codeLabel: "upload-test.sh",
      code: curlExample,
    },
  ]

  return (
    <Tabs.Root
      value={tab}
      orientation={isLgUp ? "vertical" : "horizontal"}
      onValueChange={(value) => setTab(value as GuideTab)}
      className="grid gap-5 lg:grid-cols-[15rem_minmax(0,1fr)]"
    >
      <Tabs.List className="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0">
        {guides.map((guide) => {
          const Icon = guide.icon
          return (
            <Tabs.Tab
              key={guide.id}
              value={guide.id}
              className="flex shrink-0 items-center gap-2.5 rounded-xl border border-transparent px-3 py-2.5 text-left transition outline-none hover:bg-surface focus-visible:ring-2 focus-visible:ring-accent data-[active]:border-border-strong data-[active]:bg-surface data-[active]:shadow-xs lg:w-full"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-muted [[data-active]_&]:bg-accent-soft [[data-active]_&]:text-accent">
                <Icon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold text-fg">
                  {guide.title}
                </span>
                <span className="hidden truncate text-[11px] text-muted lg:block">
                  {guide.subtitle}
                </span>
              </span>
            </Tabs.Tab>
          )
        })}
      </Tabs.List>

      <div className="min-w-0">
        {guides.map((guide) => (
          <Tabs.Panel
            key={guide.id}
            value={guide.id}
            className="space-y-4 rounded-2xl border border-border bg-surface p-5 outline-none"
          >
            <div>
              <h2 className="text-base font-semibold tracking-tight text-fg">
                {guide.title}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                {guide.limitNote}
              </p>
            </div>

            <ol className="grid gap-2.5">
              {guide.steps.map((step, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13px] leading-relaxed text-fg"
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-subtle font-mono text-[11px] font-semibold text-accent ring-1 ring-border">
                    {idx + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>

            <CodeBlock label={guide.codeLabel} code={guide.code} />
            {guide.secondaryCode && guide.secondaryCodeLabel ? (
              <CodeBlock
                label={guide.secondaryCodeLabel}
                code={guide.secondaryCode}
              />
            ) : null}
          </Tabs.Panel>
        ))}
      </div>
    </Tabs.Root>
  )
}
