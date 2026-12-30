import { Popover } from "@base-ui/react/popover"
import { ShieldCheck, SlidersHorizontal } from "lucide-react"

import {
  MAX_DIMENSION_OPTIONS,
  type UploadPreprocessSettings,
} from "../image-preprocess"

export function UploadPreprocessPopover({
  settings,
  onChange,
}: {
  settings: UploadPreprocessSettings
  onChange: (next: Partial<UploadPreprocessSettings>) => void
}) {
  const activeCount =
    (settings.stripExif ? 1 : 0) +
    (settings.convertToWebp ? 1 : 0) +
    (settings.maxDimension !== null ? 1 : 0)

  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label="上传前图片预处理选项"
        title="上传前预处理（EXIF 清理 / WebP / 尺寸限制）"
        className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
          activeCount > 0
            ? "border-accent/40 bg-accent-soft text-accent"
            : "border-border bg-surface text-muted hover:border-border-strong hover:text-fg"
        }`}
      >
        {settings.stripExif ? (
          <ShieldCheck className="size-3.5 shrink-0" />
        ) : (
          <SlidersHorizontal className="size-3.5 shrink-0" />
        )}
        <span className="hidden xl:inline text-[11px]">
          {settings.convertToWebp
            ? "EXIF/WebP"
            : settings.stripExif
              ? "去EXIF"
              : "原图"}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner sideOffset={8} align="end" className="z-50">
          <Popover.Popup className="studio-popover w-80 rounded-2xl border border-border-strong p-4 text-xs text-fg shadow-xl outline-none">
            <div className="flex items-center justify-between gap-2">
              <Popover.Title className="font-semibold text-fg">
                上传前浏览器预处理
              </Popover.Title>
              <span className="font-mono text-[10px] text-subtle">
                自动跳过动图
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              在本地浏览器完成处理后再上传，不经过第三方服务（GIF / APNG / 动图 WebP 将保持原文件跳过处理）。
            </p>

            <div className="mt-3 space-y-2.5">
              <label className="flex cursor-pointer items-start justify-between gap-3 rounded-xl border border-border bg-surface-subtle/60 p-2.5">
                <div className="min-w-0">
                  <p className="font-medium text-fg">清理 EXIF 元数据</p>
                  <p className="mt-0.5 text-[11px] text-muted">
                    去除相机参数、拍摄时间与 GPS 定位信息，保留正确画面方向。
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settings.stripExif}
                  onChange={(e) => onChange({ stripExif: e.target.checked })}
                  className="mt-0.5 size-4 shrink-0 accent-accent"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-3 rounded-xl border border-border bg-surface-subtle/60 p-2.5">
                <div className="min-w-0">
                  <p className="font-medium text-fg">转换为 WebP 格式</p>
                  <p className="mt-0.5 text-[11px] text-muted">
                    将静态 JPG/PNG 以 90% 画质转为 WebP 以减小体积（默认关闭）。
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={settings.convertToWebp}
                  onChange={(e) =>
                    onChange({ convertToWebp: e.target.checked })
                  }
                  className="mt-0.5 size-4 shrink-0 accent-accent"
                />
              </label>

              <div className="rounded-xl border border-border bg-surface-subtle/60 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-fg">最大边长限制</span>
                  <span className="text-[10px] text-subtle">仅缩小不放大</span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  {MAX_DIMENSION_OPTIONS.map((opt) => {
                    const active = settings.maxDimension === opt.value
                    return (
                      <button
                        key={String(opt.value)}
                        type="button"
                        onClick={() => onChange({ maxDimension: opt.value })}
                        className={`h-7 rounded-lg border text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                          active
                            ? "border-accent bg-accent-soft text-accent"
                            : "border-border bg-surface text-muted hover:text-fg"
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
