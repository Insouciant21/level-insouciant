import { useCallback, useEffect, useRef, useState } from "react"
import type { MediaAssetDto } from "@level-insouciant/media-client"
import {
  BookOpen,
  Copy,
  Image as ImageIcon,
  KeyRound,
  Pencil,
  RotateCcw,
  Search,
  Trash2,
} from "lucide-react"

import {
  fetchAdminAssets,
  fetchMe,
  purgeAdminAsset,
  renameAdminAsset,
  restoreAdminAsset,
  trashAdminAsset,
  type AdminMeResponse,
} from "./api"
import { GuidesPanel } from "./components/GuidesPanel"
import { TokenPanel } from "./components/TokenPanel"
import { UploadZone } from "./components/UploadZone"

type TabKey = "library" | "trash" | "tokens" | "guides"

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function App() {
  const [me, setMe] = useState<AdminMeResponse | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [tab, setTab] = useState<TabKey>("library")

  const [query, setQuery] = useState("")
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<MediaAssetDto[]>([])
  const [loadedViewKey, setLoadedViewKey] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const effectiveQuery = tab === "library" ? query : ""
  const currentViewKey = `${tab}|${effectiveQuery}|${page}`
  const requestIdRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const activeTabRef = useRef<TabKey>(tab)
  activeTabRef.current = tab

  const notify = useCallback((message: string) => {
    setToast(message)
    setTimeout(() => setToast((curr) => (curr === message ? null : curr)), 2400)
  }, [])

  useEffect(() => {
    void fetchMe()
      .then(setMe)
      .catch((err) =>
        setAuthError(
          err instanceof Error ? err.message : "需要通过 Cloudflare Access 登录"
        )
      )
  }, [])

  const loadAssets = useCallback(async (options?: { invalidateOnError?: boolean }) => {
    if (tab !== "library" && tab !== "trash") {
      abortControllerRef.current?.abort()
      requestIdRef.current += 1
      setLoading(false)
      setLoadError(null)
      return
    }
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    const reqId = ++requestIdRef.current
    const viewKey = `${tab}|${effectiveQuery}|${page}`

    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetchAdminAssets(
        {
          query: effectiveQuery,
          status: tab === "trash" ? "trashed" : "active",
          page,
          pageSize: 24,
        },
        { signal: controller.signal }
      )
      if (reqId !== requestIdRef.current) return
      setItems(res.items)
      setTotal(res.total)
      setTotalPages(res.totalPages)
      setLoadedViewKey(viewKey)
    } catch (err) {
      if (controller.signal.aborted || reqId !== requestIdRef.current) return
      const msg = err instanceof Error ? err.message : "加载图片失败"
      if (options?.invalidateOnError) {
        setLoadedViewKey(null)
      }
      setLoadError(msg)
      notify(msg)
    } finally {
      if (reqId === requestIdRef.current) {
        setLoading(false)
      }
    }
  }, [effectiveQuery, notify, page, tab])

  const loadAssetsRef = useRef(loadAssets)
  loadAssetsRef.current = loadAssets

  const handleUploaded = useCallback(() => {
    notify("上传完成")
    if (activeTabRef.current === "library") {
      void loadAssetsRef.current()
    }
  }, [notify])

  useEffect(() => {
    if (me) {
      void loadAssets()
    }
    return () => {
      abortControllerRef.current?.abort()
    }
  }, [loadAssets, me])

  async function copyText(text: string, label: string) {
    await navigator.clipboard.writeText(text)
    notify(`已复制 ${label}`)
  }

  async function handleRename(asset: MediaAssetDto) {
    const nextName = window.prompt("输入新的图片显示名称", asset.displayName)
    if (!nextName || nextName.trim() === asset.displayName) return
    try {
      await renameAdminAsset(asset.id, nextName.trim())
      notify("已更新名称")
      // Always refresh the current active view instead of patching stale state by ID,
      // preventing delayed rename responses from rolling back newer versions or search filters.
      if (
        activeTabRef.current === "library" ||
        activeTabRef.current === "trash"
      ) {
        void loadAssetsRef.current()
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "重命名失败")
    }
  }

  async function handleTrash(asset: MediaAssetDto) {
    try {
      await trashAdminAsset(asset.id)
      notify("已移入回收站（原图链接仍可访问）")
      if (
        activeTabRef.current === "library" ||
        activeTabRef.current === "trash"
      ) {
        void loadAssetsRef.current()
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "操作失败")
    }
  }

  async function handleRestore(asset: MediaAssetDto) {
    try {
      await restoreAdminAsset(asset.id)
      notify("已从回收站恢复")
      if (
        activeTabRef.current === "library" ||
        activeTabRef.current === "trash"
      ) {
        void loadAssetsRef.current()
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "恢复失败")
    }
  }

  async function handlePurge(asset: MediaAssetDto) {
    if (
      !window.confirm(
        `确认彻底删除「${asset.displayName}」？此操作不可逆并会删除 R2 原图。`
      )
    ) {
      return
    }
    try {
      await purgeAdminAsset(asset.id, asset.version)
      notify("已彻底删除")
      if (
        activeTabRef.current === "library" ||
        activeTabRef.current === "trash"
      ) {
        void loadAssetsRef.current()
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "彻底删除失败")
      // Re-fetch authoritative server state because a failed purge may have moved
      // the asset to PURGE_FAILED (where restore/rename are no longer valid).
      if (
        activeTabRef.current === "library" ||
        activeTabRef.current === "trash"
      ) {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
    }
  }

  if (authError) {
    return (
      <main className="mx-auto flex min-h-screen max-w-lg flex-col items-center justify-center p-6 text-center">
        <div className="rounded-lg border border-white/15 bg-[#141a16] p-6">
          <h1 className="text-lg font-semibold text-[#edf3e9]">
            Moeblue Media Console
          </h1>
          <p className="mt-2 text-xs text-rose-300">鉴权失败：{authError}</p>
          <p className="mt-2 text-xs text-[#8a998b]">
            请通过受 Cloudflare Access 保护的域名访问管理后台。
          </p>
        </div>
      </main>
    )
  }

  if (!me) {
    return (
      <main className="flex min-h-screen items-center justify-center text-xs text-[#8a998b]">
        正在校验管理员身份...
      </main>
    )
  }

  const viewMatchesLoaded = loadedViewKey === currentViewKey
  const visibleItems = viewMatchesLoaded ? items : []
  const visibleTotal = viewMatchesLoaded ? total : 0
  const visibleTotalPages = viewMatchesLoaded ? totalPages : 1

  return (
    <div className="min-h-screen bg-[#0e1210] text-[#e7eee5]">
      <header className="border-b border-white/10 bg-[#121714]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div>
            <h1 className="text-base font-semibold tracking-tight text-[#edf3e9]">
              Moeblue Media
            </h1>
            <p className="text-[11px] text-[#8a998b]">
              CDN: {me.publicBaseUrl} · {me.email}
            </p>
          </div>
          <span className="rounded border border-emerald-400/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
            PURGE: {me.purgePolicy.toUpperCase()}
          </span>
        </div>

        <nav className="mx-auto flex max-w-6xl gap-1 px-4 pb-2 sm:px-6">
          {(
            [
              ["library", "媒体库", ImageIcon],
              ["trash", "回收站", Trash2],
              ["tokens", "API Tokens", KeyRound],
              ["guides", "接入指南", BookOpen],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setTab(key)
                setPage(1)
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                tab === key
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "text-[#94a395] hover:bg-white/5 hover:text-[#edf3e9]"
              }`}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        {toast ? (
          <div className="mb-4 rounded-md border border-emerald-400/40 bg-emerald-500/15 px-3 py-2 text-xs text-emerald-200">
            {toast}
          </div>
        ) : null}

        {tab === "library" ? (
          <div className="grid gap-5">
            <UploadZone onUploaded={handleUploaded} />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 sm:max-w-sm">
                <Search className="pointer-events-none absolute top-2.5 left-3 size-3.5 text-[#7f8f80]" />
                <input
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setPage(1)
                  }}
                  placeholder="搜索图片名称..."
                  className="w-full rounded-md border border-white/15 bg-[#141a16] py-1.5 pr-3 pl-8 text-xs text-[#edf3e9] outline-none focus:border-emerald-400"
                />
              </div>
              <p className="text-xs text-[#8a998b]">共 {visibleTotal} 张图片</p>
            </div>
          </div>
        ) : null}

        {tab === "trash" ? (
          <div className="mb-5 rounded-md border border-amber-400/30 bg-amber-500/10 p-3 text-xs text-amber-200">
            已移入回收站（TRASHED）的图片仍保留在 R2 中、原有外链不受影响且可随时恢复；标记为「永久删除待重试」的资产可能已失去原图，不可恢复，等待重试或定时任务完成清理。
            {me.purgePolicy === "protected"
              ? " 当前处于受博客保护模式（protected），永久删除请前往博客后台媒体库联动清理文章引用。"
              : " 当前为独立模式（standalone），可直接彻底删除或重试清理。"}
          </div>
        ) : null}

        {tab === "library" || tab === "trash" ? (
          <section className="mt-5">
            {loading ? (
              <p className="text-xs text-[#8a998b]">正在加载...</p>
            ) : loadError && !viewMatchesLoaded ? (
              <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 p-6 text-center text-xs text-rose-200">
                <p>加载失败：{loadError}</p>
                <button
                  type="button"
                  onClick={() => void loadAssetsRef.current()}
                  className="mt-3 rounded border border-rose-300/40 px-3 py-1 text-xs hover:bg-rose-500/20"
                >
                  重试
                </button>
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="rounded-lg border border-white/10 bg-[#141a16] p-10 text-center text-xs text-[#8a998b]">
                {tab === "trash" ? "回收站为空" : "暂无匹配的图片"}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {visibleItems.map((asset) => {
                    const isPurgeFailed = asset.status === "PURGE_FAILED"
                    return (
                      <article
                        key={asset.id}
                        className="flex flex-col overflow-hidden rounded-lg border border-white/10 bg-[#141a16]"
                      >
                        <a
                          href={asset.publicUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="block aspect-video bg-black/35"
                        >
                          <img
                            src={asset.publicUrl}
                            alt={asset.displayName}
                            loading="lazy"
                            className="h-full w-full object-contain"
                          />
                        </a>
                        <div className="flex flex-1 flex-col gap-2 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <p
                              className="truncate text-sm font-medium text-[#edf3e9]"
                              title={asset.displayName}
                            >
                              {asset.displayName}
                            </p>
                            {isPurgeFailed ? (
                              <span className="shrink-0 rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
                                永久删除待重试
                              </span>
                            ) : null}
                          </div>
                          <p className="font-mono text-[11px] text-[#7f8f80]">
                            {asset.mimeType} · {formatSize(asset.sizeBytes)} · v
                            {asset.version}
                          </p>
                          {isPurgeFailed ? (
                            <p className="text-[11px] text-rose-300/90">
                              原图可能已从 R2 移除，不可恢复或改名。
                            </p>
                          ) : null}
                          <div className="mt-auto flex flex-wrap gap-1.5 pt-2">
                            {!isPurgeFailed ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyText(asset.publicUrl, "URL")
                                  }
                                  className="inline-flex items-center gap-1 rounded border border-white/15 px-2 py-1 text-[11px] text-[#d7e2d5] hover:bg-white/5"
                                >
                                  <Copy className="size-3" /> URL
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void copyText(
                                      `![${asset.displayName}](${asset.publicUrl})`,
                                      "Markdown"
                                    )
                                  }
                                  className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#d7e2d5] hover:bg-white/5"
                                >
                                  MD
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleRename(asset)}
                                  className="inline-flex items-center gap-1 rounded border border-white/15 px-2 py-1 text-[11px] text-[#d7e2d5] hover:bg-white/5"
                                >
                                  <Pencil className="size-3" /> 改名
                                </button>
                              </>
                            ) : null}
                            {tab === "library" ? (
                              <button
                                type="button"
                                onClick={() => void handleTrash(asset)}
                                className="inline-flex items-center gap-1 rounded border border-rose-400/35 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/10"
                              >
                                <Trash2 className="size-3" /> 回收站
                              </button>
                            ) : (
                              <>
                                {!isPurgeFailed ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleRestore(asset)}
                                    className="inline-flex items-center gap-1 rounded border border-emerald-400/40 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/10"
                                  >
                                    <RotateCcw className="size-3" /> 恢复
                                  </button>
                                ) : null}
                                {me.purgePolicy === "standalone" ? (
                                  <button
                                    type="button"
                                    onClick={() => void handlePurge(asset)}
                                    className="inline-flex items-center gap-1 rounded border border-rose-500/50 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20"
                                  >
                                    <Trash2 className="size-3" />{" "}
                                    {isPurgeFailed ? "重试彻底删除" : "彻底删除"}
                                  </button>
                                ) : null}
                              </>
                            )}
                          </div>
                        </div>
                      </article>
                    )
                  })}
                </div>

                {visibleTotalPages > 1 ? (
                  <div className="mt-5 flex items-center justify-center gap-3 text-xs">
                    <button
                      type="button"
                      disabled={page <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="rounded border border-white/15 px-3 py-1 disabled:opacity-40"
                    >
                      上一页
                    </button>
                    <span className="text-[#8a998b]">
                      {page} / {visibleTotalPages}
                    </span>
                    <button
                      type="button"
                      disabled={page >= visibleTotalPages}
                      onClick={() =>
                        setPage((p) => Math.min(visibleTotalPages, p + 1))
                      }
                      className="rounded border border-white/15 px-3 py-1 disabled:opacity-40"
                    >
                      下一页
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        {tab === "tokens" ? <TokenPanel purgePolicy={me.purgePolicy} /> : null}
        {tab === "guides" ? <GuidesPanel /> : null}
      </main>
    </div>
  )
}
