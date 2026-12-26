import { Popover } from "@base-ui/react/popover"
import { Check, ClipboardType, RotateCcw } from "lucide-react"

import {
  COPY_PRESET_OPTIONS,
  DEFAULT_CUSTOM_TEMPLATE,
  formatAssetByCopyPreset,
  getCopyPresetShortLabel,
  type CopyPresetKey,
  type CopyPresetState,
} from "../copy-presets"

const SAMPLE_PREVIEW_ASSET = {
  displayName: "架构示意图",
  publicUrl: "https://pic.moeblue.top/images/2026/12/demo.png",
  width: 1920,
  height: 1080,
  objectKey: "images/2026/12/demo.png",
  mimeType: "image/png" as const,
}

export function CopyPresetPopover({
  preset,
  onSelectPreset,
  onChangeCustomTemplate,
}: {
  preset: CopyPresetState
  onSelectPreset: (next: CopyPresetKey) => void
  onChangeCustomTemplate: (next: string) => void
}) {
  const shortLabel = getCopyPresetShortLabel(preset.active)
  const previewText = formatAssetByCopyPreset(SAMPLE_PREVIEW_ASSET, preset)

  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label="设置默认一键复制格式"
        title={`默认复制格式：${shortLabel}（点击自定义）`}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium text-muted transition hover:border-border-strong hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      >
        <ClipboardType className="size-3.5 text-accent" />
        <span className="hidden md:inline font-mono text-[11px] text-fg">
          {shortLabel}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner sideOffset={8} align="end" className="z-50">
          <Popover.Popup className="studio-popover w-80 rounded-2xl border border-border-strong p-3.5 text-xs text-fg shadow-xl outline-none">
            <div className="flex items-center justify-between gap-2">
              <Popover.Title className="font-semibold text-fg">
                默认一键复制模板
              </Popover.Title>
              <span className="font-mono text-[10px] text-subtle">
                应用于卡片与批量复制
              </span>
            </div>

            <div className="mt-2.5 space-y-1">
              {COPY_PRESET_OPTIONS.map((opt) => {
                const active = preset.active === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => onSelectPreset(opt.key)}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                      active
                        ? "bg-accent-soft text-accent"
                        : "hover:bg-surface-subtle text-fg"
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="font-medium">{opt.label}</p>
                      <p className="mt-0.5 text-[11px] text-subtle">
                        {opt.description}
                      </p>
                    </div>
                    {active ? <Check className="size-3.5 shrink-0" /> : null}
                  </button>
                )
              })}
            </div>

            {preset.active === "custom" ? (
              <div className="mt-3 space-y-2 border-t border-border pt-3">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="custom-copy-template-input"
                    className="text-[11px] font-medium text-muted"
                  >
                    模板表达式
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      onChangeCustomTemplate(DEFAULT_CUSTOM_TEMPLATE)
                    }
                    className="inline-flex items-center gap-1 text-[11px] text-subtle hover:text-fg"
                  >
                    <RotateCcw className="size-3" />
                    恢复默认
                  </button>
                </div>
                <textarea
                  id="custom-copy-template-input"
                  rows={2}
                  value={preset.customTemplate}
                  onChange={(e) => onChangeCustomTemplate(e.target.value)}
                  className="w-full rounded-lg border border-border-strong bg-surface-subtle px-2.5 py-1.5 font-mono text-[11px] text-fg outline-none focus:border-accent"
                />
                <p className="font-mono text-[10px] leading-relaxed text-subtle">
                  可用变量：{"{url}"} {"{name}"} {"{alt}"} {"{mdUrl}"}{" "}
                  {"{width}"} {"{height}"} {"{key}"} {"{mime}"}
                </p>
              </div>
            ) : null}

            <div className="mt-3 rounded-xl border border-border bg-surface-subtle/70 p-2.5">
              <p className="text-[10px] font-medium text-subtle">输出预览</p>
              <p className="mt-1 break-all font-mono text-[11px] text-fg">
                {previewText}
              </p>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
