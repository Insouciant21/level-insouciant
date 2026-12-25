import { useState } from "react"
import { Copy } from "lucide-react"

function CodeSnippet({ title, code }: { title: string; code: string }) {
  const [copied, setCopied] = useState(false)

  async function copy() {
    await navigator.clipboard.writeText(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="rounded-lg border border-white/10 bg-[#141a16] p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#edf3e9]">{title}</h3>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex items-center gap-1 rounded border border-white/15 px-2.5 py-1 text-xs text-[#cdd8cb] hover:bg-white/5"
        >
          <Copy className="size-3.5" />
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="mt-3 overflow-x-auto rounded bg-black/40 p-3 font-mono text-xs leading-relaxed text-[#c6d6c4]">
        {code}
      </pre>
    </div>
  )
}

export function GuidesPanel() {
  const origin = window.location.origin

  const picgoConfig = JSON.stringify(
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

  return (
    <div className="grid gap-4">
      <CodeSnippet
        title="PicGo（picgo-plugin-custom-uploader，单文件 <= 5 MB）"
        code={picgoConfig}
      />
      <CodeSnippet
        title="Typora 自定义命令 / CLI（支持 50 MB 流式上传与多图按序输出）"
        code={typoraCmd}
      />
      <CodeSnippet title="AI Agent / MCP Server 接入配置" code={mcpConfig} />
      <CodeSnippet title="curl 快速上传测试" code={curlExample} />
    </div>
  )
}
