import {
  useCallback,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from "react"
import {
  ACCEPTED_IMAGE_MIMES,
  createUploadScheduler,
  type MediaAssetDto,
} from "@level-insouciant/media-client"
import { Check, ImagePlus, LoaderCircle, RotateCcw, X } from "lucide-react"

import { uploadAdminFile } from "../api"

type QueueItem = {
  id: string
  file: File
  status: "pending" | "uploading" | "success" | "error"
  error?: string
}

const ACCEPTED_SET = new Set<string>(ACCEPTED_IMAGE_MIMES)

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function UploadZone({
  onUploaded,
}: {
  onUploaded: (asset: MediaAssetDto) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const schedulerRef = useRef(createUploadScheduler())
  const [dragging, setDragging] = useState(false)
  const [queue, setQueue] = useState<QueueItem[]>([])

  const startUpload = useCallback(
    (item: QueueItem) => {
      void schedulerRef.current.schedule(item.file.size, async () => {
        setQueue((curr) =>
          curr.map((row) =>
            row.id === item.id
              ? { ...row, status: "uploading", error: undefined }
              : row
          )
        )
        try {
          const asset = await uploadAdminFile(item.file)
          setQueue((curr) =>
            curr.map((row) =>
              row.id === item.id ? { ...row, status: "success" } : row
            )
          )
          onUploaded(asset)
        } catch (error) {
          setQueue((curr) =>
            curr.map((row) =>
              row.id === item.id
                ? {
                    ...row,
                    status: "error",
                    error: error instanceof Error ? error.message : "上传失败",
                  }
                : row
            )
          )
        }
      })
    },
    [onUploaded]
  )

  const enqueue = useCallback(
    (files: File[]) => {
      const valid = files.filter((file) => ACCEPTED_SET.has(file.type))
      if (valid.length === 0) return

      const items: QueueItem[] = valid.map((file) => ({
        id: `${file.name}-${file.lastModified}-${crypto.randomUUID()}`,
        file,
        status: "pending",
      }))
      setQueue((curr) => [...items, ...curr])
      for (const item of items) {
        startUpload(item)
      }
    },
    [startUpload]
  )

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    enqueue(event.target.files ? [...event.target.files] : [])
    event.target.value = ""
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    enqueue([...event.dataTransfer.files])
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    enqueue([...event.clipboardData.files])
  }

  return (
    <section className="rounded-lg border border-white/10 bg-[#141a16] p-4 sm:p-5">
      <div
        tabIndex={0}
        onDragEnter={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragOver={(e) => e.preventDefault()}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        onPaste={handlePaste}
        className={`rounded-md border border-dashed p-6 text-center transition ${
          dragging
            ? "border-emerald-400 bg-emerald-500/10"
            : "border-white/20 bg-white/[0.02]"
        }`}
      >
        <ImagePlus className="mx-auto size-7 text-emerald-400" />
        <p className="mt-2.5 text-sm font-semibold text-[#edf3e9]">
          流式直传图片到 R2
        </p>
        <p className="mt-1 text-xs text-[#94a395]">
          支持点击选择、拖拽或 Ctrl+V 粘贴 · JPG / PNG / WebP / GIF · 单张上限 50 MB
        </p>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="mt-4 inline-flex items-center rounded-md bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-[#0b120d] hover:bg-emerald-400"
        >
          选择图片
        </button>
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPTED_IMAGE_MIMES.join(",")}
          multiple
          onChange={handleChange}
          className="sr-only"
        />
      </div>

      {queue.length > 0 ? (
        <div className="mt-3 grid gap-2">
          {queue.slice(0, 8).map((item) => (
            <div
              key={item.id}
              className="flex items-center gap-3 rounded border border-white/10 bg-black/20 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-[#edf3e9]">
                  {item.file.name}
                </p>
                <p className="text-[#8a998b]">
                  {formatSize(item.file.size)}
                  {item.error ? ` · ${item.error}` : ""}
                </p>
              </div>
              {item.status === "uploading" ? (
                <LoaderCircle className="size-4 animate-spin text-emerald-400" />
              ) : item.status === "success" ? (
                <Check className="size-4 text-emerald-400" />
              ) : item.status === "error" ? (
                <button
                  type="button"
                  onClick={() => startUpload(item)}
                  className="rounded p-1 text-amber-300 hover:bg-white/10"
                  title="重试"
                >
                  <RotateCcw className="size-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                onClick={() =>
                  setQueue((curr) => curr.filter((row) => row.id !== item.id))
                }
                className="rounded p-1 text-[#8a998b] hover:bg-white/10"
                title="移除记录"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}
