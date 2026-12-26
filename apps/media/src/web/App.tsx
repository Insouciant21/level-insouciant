import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react"
import { Drawer } from "@base-ui/react/drawer"
import {
  ACCEPTED_IMAGE_MIMES,
  createUploadScheduler,
  type AcceptedImageMime,
  type MediaAssetDto,
  type MediaAssetSort,
  type MediaStorageStats,
} from "@level-insouciant/media-client"
import {
  AlertCircle,
  ArrowUpDown,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Film,
  Grid2x2,
  Grid3x3,
  HardDrive,
  Images,
  KeyRound,
  LayoutGrid,
  Link2,
  List,
  LoaderCircle,
  Menu as MenuIcon,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  RefreshCw,
  Search,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react"

import {
  batchRestoreAdminAssets,
  batchTrashAdminAssets,
  fetchAdminAssets,
  fetchMe,
  fetchStorageStats,
  purgeAdminAsset,
  renameAdminAsset,
  restoreAdminAsset,
  trashAdminAsset,
  uploadAdminFile,
  type AdminMeResponse,
} from "./api"
import {
  AssetCanvas,
  AssetCanvasSkeleton,
  type GridDensity,
  type ViewMode,
} from "./components/AssetCanvas"
import {
  AssetInspectorBody,
  MobileInspectorDrawer,
} from "./components/AssetInspector"
import { BatchActionBar } from "./components/BatchActionBar"
import { ConfirmDialog } from "./components/ConfirmDialog"
import { CopyPresetPopover } from "./components/CopyPresetPopover"
import { FilmstripBar } from "./components/FilmstripBar"
import { ImportUrlDialog } from "./components/ImportUrlDialog"
import {
  pushStudioToast,
  StudioToastProvider,
} from "./components/StudioToast"
import { TrashView } from "./components/TrashView"
import {
  EmptyLightTableDropzone,
  GlobalDropOverlay,
  UploadQueueHud,
  type UploadQueueItem,
} from "./components/UploadHud"
import {
  formatAssetByCopyPreset,
  getCopyPresetLabel,
  getCopyPresetShortLabel,
  useCopyPreset,
} from "./copy-presets"
import {
  copyToClipboard,
  formatBytes,
  formatMediaError,
  hasActiveModalOrMenu,
  isEditableElement,
  useMediaQuery,
  useStudioTheme,
  type PreviewBackdrop,
  type ThemePreference,
} from "./utils"

const AssetLightbox = lazy(() =>
  import("./components/AssetLightbox").then((m) => ({
    default: m.AssetLightbox,
  }))
)
const GuidesPanel = lazy(() =>
  import("./components/GuidesPanel").then((m) => ({ default: m.GuidesPanel }))
)
const StorageOverviewDialog = lazy(() =>
  import("./components/StorageOverviewDialog").then((m) => ({
    default: m.StorageOverviewDialog,
  }))
)
const TokenPanel = lazy(() =>
  import("./components/TokenPanel").then((m) => ({ default: m.TokenPanel }))
)

const MIME_FILTER_OPTIONS: Array<{
  value: "" | AcceptedImageMime
  label: string
}> = [
  { value: "", label: "全部" },
  { value: "image/png", label: "PNG" },
  { value: "image/jpeg", label: "JPG" },
  { value: "image/webp", label: "WEBP" },
  { value: "image/gif", label: "GIF" },
]

const SORT_OPTIONS: Array<{ value: MediaAssetSort; label: string }> = [
  { value: "created_desc", label: "最新上传" },
  { value: "created_asc", label: "最早上传" },
  { value: "size_desc", label: "体积最大" },
  { value: "size_asc", label: "体积最小" },
]

type TabKey = "library" | "trash" | "tokens" | "guides"

const ACCEPTED_SET = new Set<string>(ACCEPTED_IMAGE_MIMES)
const SEARCH_DEBOUNCE_MS = 250

const NAV_ITEMS: Array<{
  key: TabKey
  label: string
  icon: typeof Images
}> = [
  { key: "library", label: "媒体库", icon: Images },
  { key: "trash", label: "回收站", icon: Trash2 },
  { key: "tokens", label: "API Tokens", icon: KeyRound },
  { key: "guides", label: "接入指南", icon: BookOpen },
]

function applyAssetUpdateToQueue(
  queue: UploadQueueItem[],
  incoming: MediaAssetDto,
  nextRemoved: "trashed" | "purged" | undefined
): UploadQueueItem[] {
  return queue.map((row) => {
    if (row.asset?.id !== incoming.id) return row
    if (row.assetRemoved === "purged") return row
    if (incoming.version < row.asset.version) return row
    if (nextRemoved === "purged") {
      return { ...row, asset: undefined, assetRemoved: "purged" }
    }
    return { ...row, asset: incoming, assetRemoved: nextRemoved }
  })
}

function StudioBrandMark({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <img
        src="/icon.svg"
        alt=""
        className="size-8 shrink-0 rounded-lg shadow-xs"
      />
      {!compact ? (
        <div className="min-w-0">
          <p className="truncate text-[14px] leading-tight font-semibold tracking-tight text-fg">
            Moeblue Studio
          </p>
          <p className="truncate font-mono text-[10px] tracking-wider text-subtle uppercase">
            Light-table
          </p>
        </div>
      ) : null}
    </div>
  )
}

function ThemeTriToggle({
  preference,
  onChange,
  compact = false,
}: {
  preference: ThemePreference
  onChange: (next: ThemePreference) => void
  compact?: boolean
}) {
  const options: Array<{
    key: ThemePreference
    label: string
    icon: typeof Sun
  }> = [
    { key: "light", label: "浅色", icon: Sun },
    { key: "system", label: "跟随系统", icon: Monitor },
    { key: "dark", label: "深色", icon: Moon },
  ]
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([])

  if (compact) {
    const idx = options.findIndex((opt) => opt.key === preference)
    const next = options[(idx + 1) % options.length]!
    const CurrentIcon = options[idx >= 0 ? idx : 1]!.icon
    return (
      <button
        type="button"
        onClick={() => onChange(next.key)}
        title={`当前主题：${options[idx >= 0 ? idx : 1]!.label}（点击切换）`}
        aria-label="切换主题"
        className="inline-flex size-9 items-center justify-center rounded-lg border border-border bg-surface text-muted transition hover:border-border-strong hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
      >
        <CurrentIcon className="size-4" />
      </button>
    )
  }

  return (
    <div
      role="radiogroup"
      aria-label="界面主题"
      className="grid grid-cols-3 gap-0.5 rounded-lg border border-border bg-surface p-0.5"
    >
      {options.map((opt, idx) => {
        const Icon = opt.icon
        const active = preference === opt.key
        return (
          <button
            key={opt.key}
            ref={(el) => {
              buttonRefs.current[idx] = el
            }}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={`主题：${opt.label}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.key)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                e.preventDefault()
                const nextIdx = (idx + 1) % options.length
                onChange(options[nextIdx]!.key)
                buttonRefs.current[nextIdx]?.focus()
              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault()
                const prevIdx = (idx - 1 + options.length) % options.length
                onChange(options[prevIdx]!.key)
                buttonRefs.current[prevIdx]?.focus()
              }
            }}
            title={opt.label}
            className={`inline-flex h-7 items-center justify-center gap-1 rounded-md text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
              active
                ? "bg-surface-subtle text-fg ring-1 ring-border-strong"
                : "text-muted hover:text-fg"
            }`}
          >
            <Icon className="size-3.5" />
          </button>
        )
      })}
    </div>
  )
}

function StudioApp() {
  const { preference: themePref, setPreference: setThemePref } = useStudioTheme()
  const {
    preset: copyPreset,
    setActivePreset: setActiveCopyPreset,
    setCustomTemplate: setCustomCopyTemplate,
  } = useCopyPreset()
  const isMdUp = useMediaQuery("(min-width: 48rem)")
  const isXlUp = useMediaQuery("(min-width: 80rem)")

  const [me, setMe] = useState<AdminMeResponse | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)
  const [tab, setTab] = useState<TabKey>("library")

  // Chrome & layout state
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>("grid")
  const [density, setDensity] = useState<GridDensity>("comfortable")
  const [showFilmstrip, setShowFilmstrip] = useState(true)
  const [showInspector, setShowInspector] = useState(true)
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false)
  const [backdrop, setBackdrop] = useState<PreviewBackdrop>("checker")

  // Search, filter, sort & list state
  const [searchInput, setSearchInput] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [mimeFilter, setMimeFilter] = useState<"" | AcceptedImageMime>("")
  const [sort, setSort] = useState<MediaAssetSort>("created_desc")
  const [page, setPage] = useState(1)
  const [items, setItems] = useState<MediaAssetDto[]>([])
  const [loadedViewKey, setLoadedViewKey] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(false)

  // Storage overview & URL import modal
  const [stats, setStats] = useState<MediaStorageStats | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [storageDialogOpen, setStorageDialogOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)

  // Selection, multi-select batch state, pinned uploaded asset fallback, lightbox & purge confirm
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selectedIdRef = useRef<string | null>(selectedId)
  selectedIdRef.current = selectedId
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set())
  const lastCheckedIdRef = useRef<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [pinnedAsset, setPinnedAsset] = useState<MediaAssetDto | null>(null)
  const [lightboxId, setLightboxId] = useState<string | null>(null)
  const [purgeTarget, setPurgeTarget] = useState<MediaAssetDto | null>(null)
  const [purging, setPurging] = useState(false)

  // Persistent upload queue + global drag-and-drop
  const fileInputRef = useRef<HTMLInputElement>(null)
  const desktopSearchRef = useRef<HTMLInputElement>(null)
  const mobileSearchRef = useRef<HTMLInputElement>(null)
  const schedulerRef = useRef(createUploadScheduler())
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([])
  const uploadQueueRef = useRef<UploadQueueItem[]>([])
  uploadQueueRef.current = uploadQueue
  const activeUploadIdsRef = useRef(new Set<string>())
  const batchOutcomeRef = useRef(
    new Map<string, "success" | "dedup" | "error">()
  )
  const [draggingFiles, setDraggingFiles] = useState(false)
  const dragDepthRef = useRef(0)

  const effectiveQuery =
    tab === "library" || tab === "trash" ? debouncedQuery : ""
  const currentViewKey = `${tab}|${effectiveQuery}|${mimeFilter}|${sort}|${page}`
  const currentViewKeyRef = useRef(currentViewKey)
  currentViewKeyRef.current = currentViewKey
  const requestIdRef = useRef(0)
  const statsReqIdRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const activeTabRef = useRef<TabKey>(tab)
  activeTabRef.current = tab

  // Automatically release mobile modal drawers when crossing desktop breakpoints
  useEffect(() => {
    if (isMdUp) setMobileNavOpen(false)
  }, [isMdUp])

  useEffect(() => {
    if (isXlUp) setMobileInspectorOpen(false)
  }, [isXlUp])

  useEffect(() => {
    void fetchMe()
      .then(setMe)
      .catch((err) =>
        setAuthError(formatMediaError(err, "需要通过 Cloudflare Access 登录"))
      )
  }, [])

  // Cleanup object URLs on unmount
  useEffect(() => {
    return () => {
      for (const item of uploadQueueRef.current) {
        URL.revokeObjectURL(item.previewUrl)
      }
    }
  }, [])

  // Debounce search input
  useEffect(() => {
    const trimmed = searchInput.trim()
    if (!trimmed) {
      if (debouncedQuery !== "") {
        setDebouncedQuery("")
        setPage(1)
      }
      return
    }
    if (trimmed === debouncedQuery) return
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed)
      setPage(1)
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [debouncedQuery, searchInput])

  const loadStats = useCallback(async () => {
    const reqId = ++statsReqIdRef.current
    setStatsLoading(true)
    setStatsError(null)
    try {
      const next = await fetchStorageStats()
      if (reqId !== statsReqIdRef.current) return
      setStats(next)
    } catch (err) {
      if (reqId !== statsReqIdRef.current) return
      setStatsError(formatMediaError(err, "获取存储统计失败"))
    } finally {
      if (reqId === statsReqIdRef.current) {
        setStatsLoading(false)
      }
    }
  }, [])

  const loadStatsRef = useRef(loadStats)
  loadStatsRef.current = loadStats

  useEffect(() => {
    if (me) {
      void loadStats()
    }
  }, [loadStats, me])

  // Clear multi-selection whenever view parameters change
  useEffect(() => {
    setCheckedIds(new Set())
    lastCheckedIdRef.current = null
  }, [currentViewKey])

  const loadAssets = useCallback(
    async (options?: { invalidateOnError?: boolean }) => {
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
      const viewKey = `${tab}|${effectiveQuery}|${mimeFilter}|${sort}|${page}`

      setLoading(true)
      setLoadError(null)
      try {
        const res = await fetchAdminAssets(
          {
            query: effectiveQuery,
            status: tab === "trash" ? "trashed" : "active",
            mimeType: mimeFilter,
            sort,
            page,
            pageSize: 24,
          },
          { signal: controller.signal }
        )
        if (reqId !== requestIdRef.current) return

        // If current page became out-of-range after deletions, step back to last valid page
        const clampedTotalPages = Math.max(1, res.totalPages)
        if (page > clampedTotalPages) {
          setTotal(res.total)
          setTotalPages(clampedTotalPages)
          setLoadedViewKey(null)
          setPage(clampedTotalPages)
          return
        }

        setItems(res.items)
        setTotal(res.total)
        setTotalPages(clampedTotalPages)
        setLoadedViewKey(viewKey)
      } catch (err) {
        if (controller.signal.aborted || reqId !== requestIdRef.current) return
        const msg = formatMediaError(err, "加载图片失败")
        if (options?.invalidateOnError) {
          setLoadedViewKey(null)
        }
        setLoadError(msg)
        pushStudioToast({ title: "加载失败", description: msg, tone: "error" })
      } finally {
        if (reqId === requestIdRef.current) {
          setLoading(false)
        }
      }
    },
    [effectiveQuery, mimeFilter, page, sort, tab]
  )

  const loadAssetsRef = useRef(loadAssets)
  loadAssetsRef.current = loadAssets

  useEffect(() => {
    if (me) {
      void loadAssets()
    }
    return () => {
      abortControllerRef.current?.abort()
    }
  }, [loadAssets, me])

  const viewMatchesLoaded = loadedViewKey === currentViewKey
  const visibleItems = useMemo(
    () => (viewMatchesLoaded ? items : []),
    [items, viewMatchesLoaded]
  )
  const visibleTotal = viewMatchesLoaded ? total : 0
  const visibleTotalPages = viewMatchesLoaded ? totalPages : 1

  const selectableVisibleIds = useMemo(
    () =>
      new Set(
        visibleItems
          .filter((item) => tab !== "trash" || item.status !== "PURGE_FAILED")
          .map((item) => item.id)
      ),
    [tab, visibleItems]
  )

  const effectiveCheckedIds = useMemo(() => {
    if (checkedIds.size === 0) return checkedIds
    const next = new Set<string>()
    for (const id of checkedIds) {
      if (selectableVisibleIds.has(id)) next.add(id)
    }
    return next.size === checkedIds.size ? checkedIds : next
  }, [checkedIds, selectableVisibleIds])

  // Prune stale checked IDs and shift anchor when same-page list updates drop items
  useEffect(() => {
    setCheckedIds((curr) => {
      if (curr.size === 0) return curr
      const next = new Set<string>()
      for (const id of curr) {
        if (selectableVisibleIds.has(id)) next.add(id)
      }
      return next.size === curr.size ? curr : next
    })
    if (
      lastCheckedIdRef.current &&
      !selectableVisibleIds.has(lastCheckedIdRef.current)
    ) {
      lastCheckedIdRef.current = null
    }
  }, [selectableVisibleIds])

  // Keep selectedAsset resolved from current visible list, falling back to pinned uploaded asset
  const selectedFromList = useMemo(
    () =>
      selectedId
        ? (visibleItems.find((item) => item.id === selectedId) ?? null)
        : null,
    [selectedId, visibleItems]
  )
  const selectedAsset =
    selectedFromList ??
    (pinnedAsset && pinnedAsset.id === selectedId && tab === "library"
      ? pinnedAsset
      : null)

  useEffect(() => {
    if (selectedFromList && pinnedAsset && selectedFromList.id === pinnedAsset.id) {
      setPinnedAsset(null)
    }
  }, [pinnedAsset, selectedFromList])

  useEffect(() => {
    if (selectedId && viewMatchesLoaded && !selectedAsset) {
      setSelectedId(null)
      setMobileInspectorOpen(false)
    }
  }, [selectedAsset, selectedId, viewMatchesLoaded])

  // Upload queue execution with synchronous deduplication & batched refresh
  const startUploadItem = useCallback((item: UploadQueueItem) => {
    if (activeUploadIdsRef.current.has(item.id)) return
    activeUploadIdsRef.current.add(item.id)

    // Immediately transition out of error state before waiting on concurrency slot
    setUploadQueue((curr) =>
      curr.map((row) =>
        row.id === item.id
          ? { ...row, status: "pending", error: undefined }
          : row
      )
    )

    void schedulerRef.current.schedule(item.file.size, async () => {
      setUploadQueue((curr) =>
        curr.map((row) =>
          row.id === item.id
            ? { ...row, status: "uploading", error: undefined }
            : row
        )
      )
      try {
        const { asset, deduplicated } = await uploadAdminFile(item.file)
        batchOutcomeRef.current.set(item.id, deduplicated ? "dedup" : "success")
        setUploadQueue((curr) =>
          curr.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  status: "success",
                  asset,
                  deduplicated,
                  assetRemoved: undefined,
                }
              : row
          )
        )
      } catch (err) {
        batchOutcomeRef.current.set(item.id, "error")
        const msg = formatMediaError(err, "上传失败")
        setUploadQueue((curr) =>
          curr.map((row) =>
            row.id === item.id ? { ...row, status: "error", error: msg } : row
          )
        )
      } finally {
        activeUploadIdsRef.current.delete(item.id)
        if (activeUploadIdsRef.current.size === 0) {
          let success = 0
          let dedup = 0
          let error = 0
          for (const outcome of batchOutcomeRef.current.values()) {
            if (outcome === "dedup") {
              success += 1
              dedup += 1
            } else if (outcome === "success") {
              success += 1
            } else {
              error += 1
            }
          }
          batchOutcomeRef.current.clear()

          if (success > 0 && error === 0) {
            pushStudioToast({
              title:
                dedup === success
                  ? `已秒传复用 ${dedup} 张相同图片`
                  : dedup > 0
                    ? `已处理 ${success} 张图片（含 ${dedup} 张秒传复用）`
                    : `已上传 ${success} 张图片`,
              tone: "success",
            })
          } else if (success > 0 && error > 0) {
            pushStudioToast({
              title: `上传队列结束：${success} 成功 / ${error} 失败`,
              description: "可在右下角队列中对失败项点击重试。",
              tone: "info",
            })
          } else if (error > 0) {
            pushStudioToast({
              title: `${error} 张图片上传失败`,
              description: "请检查右下角上传队列错误原因或重试。",
              tone: "error",
            })
          }

          if (success > 0) {
            void loadStatsRef.current()
            if (activeTabRef.current === "library") {
              void loadAssetsRef.current()
            }
          }
        }
      }
    })
  }, [])

  const enqueueFiles = useCallback(
    (rawFiles: File[]) => {
      if (rawFiles.length === 0) return
      const valid = rawFiles.filter((file) => ACCEPTED_SET.has(file.type))
      const skipped = rawFiles.length - valid.length

      if (skipped > 0) {
        pushStudioToast({
          title: `已跳过 ${skipped} 个不支持的文件`,
          description: "仅支持 JPG / PNG / WebP / GIF 格式图片。",
          tone: "error",
        })
      }
      if (valid.length === 0) return

      const nextItems: UploadQueueItem[] = valid.map((file) => ({
        id: `${file.name}-${file.lastModified}-${crypto.randomUUID()}`,
        file,
        previewUrl: URL.createObjectURL(file),
        status: "pending",
      }))
      setUploadQueue((curr) => [...nextItems, ...curr])
      for (const item of nextItems) {
        startUploadItem(item)
      }
    },
    [startUploadItem]
  )

  function handleDismissUploadItem(id: string) {
    if (activeUploadIdsRef.current.has(id)) return
    const target = uploadQueueRef.current.find((item) => item.id === id)
    if (target) URL.revokeObjectURL(target.previewUrl)
    setUploadQueue((curr) => curr.filter((item) => item.id !== id))
  }

  function handleClearFinishedUploads() {
    const urlsToRevoke = uploadQueueRef.current
      .filter((item) => item.status === "success")
      .map((item) => item.previewUrl)
    setUploadQueue((curr) => curr.filter((item) => item.status !== "success"))
    for (const url of urlsToRevoke) {
      URL.revokeObjectURL(url)
    }
  }

  // Global drag-and-drop + global Ctrl/Cmd+V paste + `/` search focus
  useEffect(() => {
    if (!me) return

    function hasFiles(dt: DataTransfer | null): boolean {
      if (!dt) return false
      return Array.from(dt.types).includes("Files")
    }

    function onDragEnter(e: DragEvent) {
      if (!hasFiles(e.dataTransfer)) return
      e.preventDefault()
      if (hasActiveModalOrMenu()) return
      dragDepthRef.current += 1
      setDraggingFiles(true)
    }

    function onDragOver(e: DragEvent) {
      if (!hasFiles(e.dataTransfer)) return
      e.preventDefault()
    }

    function onDragLeave(e: DragEvent) {
      if (!hasFiles(e.dataTransfer)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) {
        setDraggingFiles(false)
      }
    }

    function onDrop(e: DragEvent) {
      if (!hasFiles(e.dataTransfer)) return
      e.preventDefault()
      dragDepthRef.current = 0
      setDraggingFiles(false)
      if (hasActiveModalOrMenu()) return
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : []
      enqueueFiles(files)
    }

    function onPaste(e: ClipboardEvent) {
      if (
        e.defaultPrevented ||
        hasActiveModalOrMenu() ||
        isEditableElement(e.target) ||
        isEditableElement(document.activeElement)
      ) {
        return
      }
      const files = e.clipboardData ? Array.from(e.clipboardData.files) : []
      if (files.length === 0) return
      e.preventDefault()
      enqueueFiles(files)
    }

    function onKeyDown(e: KeyboardEvent) {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !hasActiveModalOrMenu() &&
        !isEditableElement(e.target)
      ) {
        setCheckedIds((curr) => (curr.size > 0 ? new Set() : curr))
        lastCheckedIdRef.current = null
        return
      }
      if (
        e.key === "/" &&
        !e.defaultPrevented &&
        !e.isComposing &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !hasActiveModalOrMenu() &&
        !isEditableElement(e.target)
      ) {
        if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
          e.preventDefault()
          const targetInput =
            desktopSearchRef.current && desktopSearchRef.current.offsetParent !== null
              ? desktopSearchRef.current
              : mobileSearchRef.current
          targetInput?.focus()
        }
      }
    }

    window.addEventListener("dragenter", onDragEnter)
    window.addEventListener("dragover", onDragOver)
    window.addEventListener("dragleave", onDragLeave)
    window.addEventListener("drop", onDrop)
    window.addEventListener("paste", onPaste)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("dragenter", onDragEnter)
      window.removeEventListener("dragover", onDragOver)
      window.removeEventListener("dragleave", onDragLeave)
      window.removeEventListener("drop", onDrop)
      window.removeEventListener("paste", onPaste)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [enqueueFiles, me])

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files ? Array.from(e.target.files) : []
    enqueueFiles(files)
    e.target.value = ""
  }

  function handleSelectAsset(
    asset: MediaAssetDto,
    options?: { openInspector?: boolean }
  ) {
    setPinnedAsset(null)
    setSelectedId(asset.id)
    if (options?.openInspector) {
      if (!isXlUp) {
        setMobileInspectorOpen(true)
      } else if (!showInspector) {
        setShowInspector(true)
      }
    }
  }

  async function handleRename(
    asset: MediaAssetDto,
    nextName: string
  ): Promise<boolean> {
    try {
      const updated = await renameAdminAsset(asset.id, nextName)
      setItems((curr) =>
        curr.map((row) =>
          row.id === updated.id && updated.version >= row.version
            ? updated
            : row
        )
      )
      setPinnedAsset((curr) =>
        curr && curr.id === updated.id && updated.version >= curr.version
          ? updated
          : curr
      )
      setUploadQueue((curr) =>
        applyAssetUpdateToQueue(
          curr,
          updated,
          updated.status === "TRASHED" ? "trashed" : undefined
        )
      )
      pushStudioToast({ title: "已更新显示名称", tone: "success" })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      return true
    } catch (err) {
      pushStudioToast({
        title: "重命名失败",
        description: formatMediaError(err),
        tone: "error",
      })
      return false
    }
  }

  async function handleRestore(asset: MediaAssetDto): Promise<boolean> {
    try {
      const restored = await restoreAdminAsset(asset.id)
      if (activeTabRef.current === "trash") {
        setItems((curr) => curr.filter((row) => row.id !== asset.id))
        setTotal((curr) => Math.max(0, curr - 1))
      }
      setUploadQueue((curr) =>
        applyAssetUpdateToQueue(curr, restored, undefined)
      )
      pushStudioToast({
        title: `已恢复「${asset.displayName}」`,
        tone: "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      return true
    } catch (err) {
      pushStudioToast({
        title: "恢复失败",
        description: formatMediaError(err),
        tone: "error",
      })
      return false
    }
  }

  async function handleTrash(asset: MediaAssetDto): Promise<boolean> {
    try {
      const trashed = await trashAdminAsset(asset.id)
      if (activeTabRef.current === "library") {
        setItems((curr) => curr.filter((row) => row.id !== asset.id))
        setTotal((curr) => Math.max(0, curr - 1))
        setPinnedAsset((curr) => (curr && curr.id === asset.id ? null : curr))
      }
      setUploadQueue((curr) =>
        applyAssetUpdateToQueue(curr, trashed, "trashed")
      )
      pushStudioToast({
        title: `已移入回收站「${asset.displayName}」`,
        description: "原图直链仍可访问，可随时撤销或恢复。",
        tone: "info",
        actionLabel: "撤销",
        onAction: () => {
          void handleRestore(trashed)
        },
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      return true
    } catch (err) {
      pushStudioToast({
        title: "移入回收站失败",
        description: formatMediaError(err),
        tone: "error",
      })
      return false
    }
  }

  function handleToggleCheck(
    asset: MediaAssetDto,
    index: number,
    shiftKey: boolean
  ) {
    // Capture prior anchor synchronously BEFORE updating ref / queuing state updater
    const prevAnchorId = lastCheckedIdRef.current
    const anchorIndex = prevAnchorId
      ? visibleItems.findIndex((item) => item.id === prevAnchorId)
      : -1
    const snapshotItems = visibleItems
    const currentTab = tab

    lastCheckedIdRef.current = asset.id

    setCheckedIds((curr) => {
      const next = new Set(curr)
      if (shiftKey && anchorIndex >= 0 && anchorIndex < snapshotItems.length) {
        const start = Math.min(anchorIndex, index)
        const end = Math.max(anchorIndex, index)
        const shouldSelect = !curr.has(asset.id)
        for (let i = start; i <= end; i += 1) {
          const target = snapshotItems[i]
          if (!target) continue
          if (currentTab === "trash" && target.status === "PURGE_FAILED") {
            continue
          }
          if (shouldSelect) next.add(target.id)
          else next.delete(target.id)
        }
      } else if (next.has(asset.id)) {
        next.delete(asset.id)
      } else {
        next.add(asset.id)
      }
      return next
    })
  }

  async function handleBatchCopy() {
    const selectedAssets = visibleItems.filter((item) =>
      effectiveCheckedIds.has(item.id)
    )
    if (selectedAssets.length === 0) return
    const text = selectedAssets
      .map((asset) => formatAssetByCopyPreset(asset, copyPreset))
      .join("\n")
    const ok = await copyToClipboard(text)
    if (ok) {
      pushStudioToast({
        title: `已批量复制 ${selectedAssets.length} 张图片的${getCopyPresetLabel(copyPreset.active)}`,
        tone: "success",
      })
    } else {
      pushStudioToast({
        title: "剪贴板写入失败",
        tone: "error",
      })
    }
  }

  async function handleBatchTrash() {
    const ids = visibleItems
      .filter((item) => effectiveCheckedIds.has(item.id))
      .map((item) => item.id)
    if (ids.length === 0 || batchBusy) return
    const snapshotViewKey = currentViewKeyRef.current
    setBatchBusy(true)
    try {
      const res = await batchTrashAdminAssets(ids)
      const trashedMap = new Map(res.succeeded.map((a) => [a.id, a]))
      if (currentViewKeyRef.current === snapshotViewKey) {
        setItems((curr) => curr.filter((row) => !trashedMap.has(row.id)))
        setTotal((curr) => Math.max(0, curr - res.succeeded.length))
        setCheckedIds((curr) => {
          if (curr.size === 0 || trashedMap.size === 0) return curr
          const next = new Set(curr)
          for (const id of trashedMap.keys()) next.delete(id)
          return next.size === curr.size ? curr : next
        })
        if (
          lastCheckedIdRef.current &&
          trashedMap.has(lastCheckedIdRef.current)
        ) {
          lastCheckedIdRef.current = null
        }
        if (selectedIdRef.current && trashedMap.has(selectedIdRef.current)) {
          setSelectedId(null)
          setPinnedAsset(null)
          setMobileInspectorOpen(false)
        }
      }
      setUploadQueue((curr) => {
        let next = curr
        for (const trashed of res.succeeded) {
          next = applyAssetUpdateToQueue(next, trashed, "trashed")
        }
        return next
      })
      pushStudioToast({
        title:
          res.failed.length > 0
            ? `批量移入回收站：${res.succeeded.length} 成功 / ${res.failed.length} 失败`
            : `已将 ${res.succeeded.length} 张图片移入回收站`,
        tone: res.failed.length > 0 ? "info" : "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
    } catch (err) {
      pushStudioToast({
        title: "批量移入回收站失败",
        description: formatMediaError(err),
        tone: "error",
      })
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleBatchRestore() {
    const ids = visibleItems
      .filter(
        (item) =>
          effectiveCheckedIds.has(item.id) && item.status !== "PURGE_FAILED"
      )
      .map((item) => item.id)
    if (ids.length === 0 || batchBusy) return
    const snapshotViewKey = currentViewKeyRef.current
    setBatchBusy(true)
    try {
      const res = await batchRestoreAdminAssets(ids)
      const restoredMap = new Map(res.succeeded.map((a) => [a.id, a]))
      if (currentViewKeyRef.current === snapshotViewKey) {
        setItems((curr) => curr.filter((row) => !restoredMap.has(row.id)))
        setTotal((curr) => Math.max(0, curr - res.succeeded.length))
        setCheckedIds((curr) => {
          if (curr.size === 0 || restoredMap.size === 0) return curr
          const next = new Set(curr)
          for (const id of restoredMap.keys()) next.delete(id)
          return next.size === curr.size ? curr : next
        })
        if (
          lastCheckedIdRef.current &&
          restoredMap.has(lastCheckedIdRef.current)
        ) {
          lastCheckedIdRef.current = null
        }
      }
      setUploadQueue((curr) => {
        let next = curr
        for (const restored of res.succeeded) {
          next = applyAssetUpdateToQueue(next, restored, undefined)
        }
        return next
      })
      pushStudioToast({
        title:
          res.failed.length > 0
            ? `批量恢复：${res.succeeded.length} 成功 / ${res.failed.length} 失败`
            : `已恢复 ${res.succeeded.length} 张图片`,
        tone: res.failed.length > 0 ? "info" : "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
    } catch (err) {
      pushStudioToast({
        title: "批量恢复失败",
        description: formatMediaError(err),
        tone: "error",
      })
    } finally {
      setBatchBusy(false)
    }
  }

  async function handleConfirmPurge() {
    if (!purgeTarget) return
    setPurging(true)
    try {
      await purgeAdminAsset(purgeTarget.id, purgeTarget.version)
      const purgedId = purgeTarget.id
      const purgedName = purgeTarget.displayName
      setPurgeTarget(null)
      setItems((curr) => curr.filter((row) => row.id !== purgedId))
      setTotal((curr) => Math.max(0, curr - 1))
      setUploadQueue((curr) =>
        curr.map((row) =>
          row.asset?.id === purgedId
            ? { ...row, asset: undefined, assetRemoved: "purged" }
            : row
        )
      )
      if (selectedIdRef.current === purgedId) {
        setSelectedId(null)
        setPinnedAsset(null)
        setMobileInspectorOpen(false)
      }
      pushStudioToast({
        title: `已彻底删除「${purgedName}」`,
        tone: "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
    } catch (err) {
      pushStudioToast({
        title: "彻底删除失败",
        description: formatMediaError(err),
        tone: "error",
      })
      setPurgeTarget(null)
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
    } finally {
      setPurging(false)
    }
  }

  function switchTab(next: TabKey) {
    setTab(next)
    setSearchInput("")
    setDebouncedQuery("")
    setMimeFilter("")
    setPage(1)
    setSelectedId(null)
    setCheckedIds(new Set())
    lastCheckedIdRef.current = null
    setPinnedAsset(null)
    setLightboxId(null)
    setMobileInspectorOpen(false)
    setMobileNavOpen(false)
  }

  if (authError) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-canvas p-6">
        <div className="studio-dialog w-full max-w-md rounded-2xl border border-border-strong p-6 text-center">
          <div className="mx-auto flex size-11 items-center justify-center rounded-xl bg-danger-soft text-danger">
            <AlertCircle className="size-5" />
          </div>
          <h1 className="mt-4 text-base font-semibold tracking-tight text-fg">
            Moeblue Studio 鉴权受限
          </h1>
          <p className="mt-2 text-xs leading-relaxed text-danger">{authError}</p>
          <p className="mt-2 text-xs leading-relaxed text-muted">
            请通过受 Cloudflare Access Zero Trust 保护的域名访问管理光台。
          </p>
        </div>
      </main>
    )
  }

  if (!me) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-canvas text-muted">
        <LoaderCircle className="size-5 animate-spin text-accent" />
        <p className="text-xs">正在校验 Cloudflare Access 身份…</p>
      </main>
    )
  }

  const cdnHost = me.publicBaseUrl.replace(/^https?:\/\//, "")
  const showAssetWorkbench = tab === "library" || tab === "trash"
  const activeNav = NAV_ITEMS.find((item) => item.key === tab) ?? NAV_ITEMS[0]!
  const inspectorActive = isXlUp ? showInspector : mobileInspectorOpen

  const sidebarNavContent = (compact: boolean) => (
    <div className="flex h-full flex-col">
      <div
        className={`flex h-14 items-center border-b border-border ${
          compact ? "justify-center px-2" : "justify-between px-4"
        }`}
      >
        <StudioBrandMark compact={compact} />
      </div>

      <nav aria-label="主导航" className="flex-1 space-y-1 p-2.5">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon
          const active = tab === item.key
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => switchTab(item.key)}
              title={compact ? item.label : undefined}
              aria-current={active ? "page" : undefined}
              className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                compact ? "justify-center" : ""
              } ${
                active
                  ? "bg-surface text-fg shadow-xs ring-1 ring-border-strong"
                  : "text-muted hover:bg-surface/60 hover:text-fg"
              }`}
            >
              <Icon
                className={`size-4 shrink-0 ${active ? "text-accent" : ""}`}
              />
              {!compact ? <span className="truncate">{item.label}</span> : null}
            </button>
          )
        })}
      </nav>

      <div className="space-y-3 border-t border-border p-3">
        {compact ? (
          <button
            type="button"
            onClick={() => {
              setStorageDialogOpen(true)
              void loadStatsRef.current()
            }}
            title="R2 存储概览"
            aria-label="打开 R2 存储概览"
            className="flex h-8 w-full items-center justify-center rounded-xl border border-border bg-surface text-muted transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            <HardDrive className="size-4" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              setStorageDialogOpen(true)
              void loadStatsRef.current()
            }}
            className="w-full rounded-xl border border-border bg-surface/80 px-3 py-2.5 text-left transition hover:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-fg">
                <HardDrive className="size-3.5 text-accent" />
                R2 存储空间
              </span>
              <span className="font-mono text-[10px] text-subtle tabular-nums">
                {stats ? `${stats.activeCount} 张` : "…"}
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-border">
              <div
                className="h-full rounded-full bg-accent transition-all"
                style={{
                  width: stats
                    ? `${Math.max(
                        stats.activeBytes + stats.trashedBytes > 0 ? 3 : 0,
                        Math.min(
                          100,
                          ((stats.activeBytes + stats.trashedBytes) /
                            (stats.quotaBytes || 10 * 1024 * 1024 * 1024)) *
                            100
                        )
                      )}%`
                    : "0%",
                }}
              />
            </div>
            <p className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-muted tabular-nums">
              <span>
                {stats
                  ? formatBytes(stats.activeBytes + stats.trashedBytes)
                  : "统计中…"}
              </span>
              <span>/ 10 GB</span>
            </p>
          </button>
        )}

        <ThemeTriToggle
          preference={themePref}
          onChange={setThemePref}
          compact={compact}
        />

        {!compact ? (
          <div className="rounded-xl border border-border bg-surface/75 px-3 py-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span
                className="truncate font-mono text-fg"
                title={me.publicBaseUrl}
              >
                {cdnHost}
              </span>
              <span className="size-1.5 shrink-0 rounded-full bg-success" />
            </div>
            <p className="mt-1 truncate text-muted" title={me.email}>
              {me.email}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-canvas text-fg">
      {/* Hidden shared file picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_IMAGE_MIMES.join(",")}
        multiple
        onChange={handleFileInputChange}
        className="sr-only"
      />

      {/* Desktop collapsible left studio rail */}
      <aside
        className={`hidden shrink-0 border-r border-border bg-rail transition-[width] duration-200 md:block ${
          sidebarCollapsed ? "w-16" : "w-56"
        }`}
      >
        {sidebarNavContent(sidebarCollapsed)}
      </aside>

      {/* Mobile navigation drawer — unmounted on desktop so modal lock never leaks across breakpoints */}
      {!isMdUp ? (
        <Drawer.Root
          open={mobileNavOpen}
          swipeDirection="left"
          onOpenChange={setMobileNavOpen}
        >
          <Drawer.Portal>
            <Drawer.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
            <Drawer.Viewport className="fixed inset-0 z-50 flex justify-start">
              <Drawer.Popup className="studio-dialog h-full w-64 border-r border-border-strong bg-rail">
                <Drawer.Title className="sr-only">站点导航</Drawer.Title>
                <Drawer.Description className="sr-only">
                  切换媒体库、回收站、API Tokens 与接入指南
                </Drawer.Description>
                {sidebarNavContent(false)}
              </Drawer.Popup>
            </Drawer.Viewport>
          </Drawer.Portal>
        </Drawer.Root>
      ) : null}

      {/* Main studio area: Top bar + Center canvas (+ optional Right Inspector) */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Top optical control bar */}
        <header className="studio-glass z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="打开导航菜单"
              className="inline-flex size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none md:hidden"
            >
              <MenuIcon className="size-4.5" />
            </button>

            <button
              type="button"
              onClick={() => setSidebarCollapsed((v) => !v)}
              aria-label={sidebarCollapsed ? "展开侧栏" : "折叠侧栏"}
              title={sidebarCollapsed ? "展开侧栏" : "折叠侧栏"}
              className="hidden size-8 items-center justify-center rounded-lg text-muted transition hover:bg-surface-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none md:inline-flex"
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="size-4" />
              ) : (
                <PanelLeftClose className="size-4" />
              )}
            </button>

            <h1 className="truncate text-[15px] font-semibold tracking-tight text-fg">
              {activeNav.label}
            </h1>

            {showAssetWorkbench && viewMatchesLoaded ? (
              <span className="hidden rounded-full bg-surface-subtle px-2 py-0.5 font-mono text-[11px] text-muted ring-1 ring-border tabular-nums sm:inline">
                {visibleTotal}
              </span>
            ) : null}

            {showAssetWorkbench && loading && viewMatchesLoaded ? (
              <LoaderCircle
                aria-label="后台同步中"
                className="size-3.5 animate-spin text-accent"
              />
            ) : null}
          </div>

          {/* Center search bar (Desktop) */}
          {showAssetWorkbench ? (
            <div className="relative hidden max-w-sm flex-1 sm:block">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
              <input
                ref={desktopSearchRef}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={
                  tab === "trash"
                    ? "筛选回收站图片… ( / )"
                    : "搜索图片名称… ( / )"
                }
                aria-label="搜索图片名称"
                className="h-8 w-full rounded-lg border border-border-strong bg-surface/90 pr-7 pl-8 text-xs text-fg outline-none placeholder:text-subtle focus:border-accent focus:ring-2 focus:ring-accent/20"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => setSearchInput("")}
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-subtle hover:text-fg"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          ) : (
            <div className="flex-1" />
          )}

          {/* Right studio view controls + primary Upload CTA */}
          <div className="flex shrink-0 items-center gap-1.5">
            {tab === "library" ? (
              <>
                <div className="hidden items-center rounded-lg border border-border bg-surface p-0.5 lg:flex">
                  <button
                    type="button"
                    onClick={() => setViewMode("grid")}
                    title="光台画廊网格"
                    aria-label="网格视图"
                    className={`inline-flex size-7 items-center justify-center rounded-md transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                      viewMode === "grid"
                        ? "bg-surface-subtle text-fg ring-1 ring-border-strong"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    <LayoutGrid className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("list")}
                    title="紧凑列表"
                    aria-label="列表视图"
                    className={`inline-flex size-7 items-center justify-center rounded-md transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                      viewMode === "list"
                        ? "bg-surface-subtle text-fg ring-1 ring-border-strong"
                        : "text-muted hover:text-fg"
                    }`}
                  >
                    <List className="size-3.5" />
                  </button>
                </div>

                {viewMode === "grid" ? (
                  <button
                    type="button"
                    onClick={() =>
                      setDensity((curr) =>
                        curr === "compact"
                          ? "comfortable"
                          : curr === "comfortable"
                            ? "large"
                            : "compact"
                      )
                    }
                    title={`缩略图密度：${
                      density === "compact"
                        ? "紧凑"
                        : density === "large"
                          ? "大图"
                          : "标准"
                    }（点击切换）`}
                    aria-label="切换网格密度"
                    className="hidden size-8 items-center justify-center rounded-lg border border-border bg-surface text-muted transition hover:border-border-strong hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none lg:inline-flex"
                  >
                    {density === "compact" ? (
                      <Grid3x3 className="size-3.5" />
                    ) : (
                      <Grid2x2 className="size-3.5" />
                    )}
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => setShowFilmstrip((v) => !v)}
                  title={showFilmstrip ? "隐藏底部胶片条" : "显示底部胶片条"}
                  aria-label="切换底部胶片条"
                  className={`hidden size-8 items-center justify-center rounded-lg border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none lg:inline-flex ${
                    showFilmstrip
                      ? "border-accent/40 bg-accent-soft text-accent"
                      : "border-border bg-surface text-muted hover:text-fg"
                  }`}
                >
                  <Film className="size-3.5" />
                </button>
              </>
            ) : null}

            {showAssetWorkbench ? (
              <>
                <CopyPresetPopover
                  preset={copyPreset}
                  onSelectPreset={setActiveCopyPreset}
                  onChangeCustomTemplate={setCustomCopyTemplate}
                />

                <button
                  type="button"
                  onClick={() => void loadAssetsRef.current()}
                  title="刷新当前视图"
                  aria-label="刷新"
                  className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-surface text-muted transition hover:border-border-strong hover:text-fg focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  <RefreshCw
                    className={`size-3.5 ${loading ? "animate-spin" : ""}`}
                  />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!isXlUp) {
                      setMobileInspectorOpen((v) => !v)
                    } else {
                      setShowInspector((v) => !v)
                    }
                  }}
                  title="切换右侧检视面板"
                  aria-label="切换检视面板"
                  aria-pressed={inspectorActive}
                  className={`inline-flex size-8 items-center justify-center rounded-lg border transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                    inspectorActive
                      ? "border-accent/40 bg-accent-soft text-accent"
                      : "border-border bg-surface text-muted hover:text-fg"
                  }`}
                >
                  <PanelRight className="size-3.5" />
                </button>
              </>
            ) : null}

            <button
              type="button"
              onClick={() => setImportDialogOpen(true)}
              title="从外部图片 URL 转存至 R2"
              aria-label="外链 URL 转存"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 text-xs font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <Link2 className="size-3.5" />
              <span className="hidden sm:inline">转存</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary-bg px-3 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              <Upload className="size-3.5" />
              <span>上传</span>
            </button>
          </div>
        </header>

        {/* Mobile search row */}
        {showAssetWorkbench ? (
          <div className="border-b border-border bg-canvas px-3 py-2 sm:hidden">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
              <input
                ref={mobileSearchRef}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={
                  tab === "trash" ? "筛选回收站图片…" : "搜索图片名称…"
                }
                aria-label="搜索图片名称"
                className="h-8 w-full rounded-lg border border-border-strong bg-surface pr-7 pl-8 text-xs text-fg outline-none focus:border-accent"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => setSearchInput("")}
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-subtle"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Workbench split: Scrollable neutral gray canvas + Right non-modal Inspector */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="relative flex min-w-0 flex-1 flex-col overflow-y-auto px-4 py-5 sm:px-6 lg:px-8">
            <div className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col">
              {showAssetWorkbench ? (
                <>
                  {/* Format filter & sort studio sub-bar */}
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div
                      role="group"
                      aria-label="按图片格式筛选"
                      className="flex flex-wrap items-center gap-1"
                    >
                      {MIME_FILTER_OPTIONS.map((opt) => {
                        const active = mimeFilter === opt.value
                        return (
                          <button
                            key={opt.label}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setMimeFilter(opt.value)
                              setPage(1)
                            }}
                            className={`h-7 rounded-lg px-2.5 font-mono text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                              active
                                ? "bg-accent-soft text-accent ring-1 ring-accent/40"
                                : "border border-border bg-surface text-muted hover:border-border-strong hover:text-fg"
                            }`}
                          >
                            {opt.label}
                          </button>
                        )
                      })}
                    </div>

                    <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs text-muted">
                      <ArrowUpDown className="size-3.5 text-subtle" />
                      <span className="sr-only">排序方式</span>
                      <select
                        value={sort}
                        onChange={(e) => {
                          setSort(e.target.value as MediaAssetSort)
                          setPage(1)
                        }}
                        aria-label="排序方式"
                        className="bg-transparent text-xs font-medium text-fg outline-none"
                      >
                        {SORT_OPTIONS.map((opt) => (
                          <option
                            key={opt.value}
                            value={opt.value}
                            className="bg-surface text-fg"
                          >
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {loading && !viewMatchesLoaded ? (
                    <AssetCanvasSkeleton viewMode={viewMode} density={density} />
                  ) : loadError && !viewMatchesLoaded ? (
                    <div className="mx-auto my-auto max-w-md rounded-2xl border border-danger/30 bg-danger-soft p-6 text-center text-xs text-danger">
                      <p className="font-medium">加载失败：{loadError}</p>
                      <button
                        type="button"
                        onClick={() => void loadAssetsRef.current()}
                        className="mt-3 rounded-lg border border-danger/40 px-3.5 py-1.5 font-medium hover:bg-danger hover:text-danger-fg"
                      >
                        重试加载
                      </button>
                    </div>
                  ) : tab === "library" ? (
                    visibleItems.length === 0 ? (
                      debouncedQuery || mimeFilter ? (
                        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong bg-surface/60 px-6 py-16 text-center">
                          <Search className="size-6 text-subtle" />
                          <p className="mt-3 text-sm font-medium text-fg">
                            当前筛选条件下未找到匹配图片
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setSearchInput("")
                              setMimeFilter("")
                            }}
                            className="mt-3 rounded-lg border border-border-strong bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                          >
                            清除筛选条件
                          </button>
                        </div>
                      ) : (
                        <EmptyLightTableDropzone
                          onPickFiles={() => fileInputRef.current?.click()}
                        />
                      )
                    ) : (
                      <>
                        <AssetCanvas
                          items={visibleItems}
                          selectedId={selectedId}
                          checkedIds={effectiveCheckedIds}
                          viewMode={viewMode}
                          density={density}
                          delivery={{
                            publicBaseUrl: me.publicBaseUrl,
                            imageTransformsEnabled: Boolean(
                              me.imageTransformsEnabled
                            ),
                          }}
                          copyPreset={copyPreset}
                          onSelect={handleSelectAsset}
                          onToggleCheck={handleToggleCheck}
                          onOpenLightbox={(asset) => {
                            setPinnedAsset(null)
                            setSelectedId(asset.id)
                            setLightboxId(asset.id)
                          }}
                          onCopySuccess={(label) =>
                            pushStudioToast({
                              title: `已复制 ${label}`,
                              tone: "success",
                              timeout: 1800,
                            })
                          }
                          onCopyError={() =>
                            pushStudioToast({
                              title: "剪贴板写入失败",
                              description: "可在右侧检视面板手动选中直链复制。",
                              tone: "error",
                            })
                          }
                          onTrash={(asset) => void handleTrash(asset)}
                        />

                        {showFilmstrip && effectiveCheckedIds.size === 0 ? (
                          <FilmstripBar
                            items={visibleItems}
                            selectedId={selectedId}
                            delivery={{
                              publicBaseUrl: me.publicBaseUrl,
                              imageTransformsEnabled: Boolean(
                                me.imageTransformsEnabled
                              ),
                            }}
                            onSelect={(asset) => {
                              setPinnedAsset(null)
                              setSelectedId(asset.id)
                            }}
                            onOpenLightbox={(asset) => {
                              setPinnedAsset(null)
                              setSelectedId(asset.id)
                              setLightboxId(asset.id)
                            }}
                          />
                        ) : null}
                      </>
                    )
                  ) : (
                    <TrashView
                      items={visibleItems}
                      selectedId={selectedId}
                      checkedIds={effectiveCheckedIds}
                      purgePolicy={me.purgePolicy}
                      delivery={{
                        publicBaseUrl: me.publicBaseUrl,
                        imageTransformsEnabled: Boolean(
                          me.imageTransformsEnabled
                        ),
                      }}
                      activeQuery={
                        debouncedQuery ||
                        (mimeFilter
                          ? MIME_FILTER_OPTIONS.find((o) => o.value === mimeFilter)
                              ?.label ?? ""
                          : "")
                      }
                      onClearQuery={() => {
                        setSearchInput("")
                        setMimeFilter("")
                      }}
                      onSelect={handleSelectAsset}
                      onToggleCheck={handleToggleCheck}
                      onRestore={(asset) => void handleRestore(asset)}
                      onRequestPurge={(asset) => setPurgeTarget(asset)}
                    />
                  )}

                  {/* Pagination */}
                  {visibleTotalPages > 1 ? (
                    <div className="mt-6 flex items-center justify-center gap-2 pb-2 text-xs">
                      <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-border-strong bg-surface px-3 font-medium text-fg transition hover:border-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronLeft className="size-3.5" />
                        上一页
                      </button>
                      <span className="px-2 font-mono text-muted tabular-nums">
                        {page} / {visibleTotalPages}
                      </span>
                      <button
                        type="button"
                        disabled={page >= visibleTotalPages}
                        onClick={() =>
                          setPage((p) => Math.min(visibleTotalPages, p + 1))
                        }
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-border-strong bg-surface px-3 font-medium text-fg transition hover:border-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        下一页
                        <ChevronRight className="size-3.5" />
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}

              {tab === "tokens" ? (
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center py-16 text-xs text-muted">
                      <LoaderCircle className="mr-2 size-4 animate-spin text-accent" />
                      加载 API Tokens…
                    </div>
                  }
                >
                  <TokenPanel purgePolicy={me.purgePolicy} />
                </Suspense>
              ) : null}

              {tab === "guides" ? (
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center py-16 text-xs text-muted">
                      <LoaderCircle className="mr-2 size-4 animate-spin text-accent" />
                      加载接入指南…
                    </div>
                  }
                >
                  <GuidesPanel />
                </Suspense>
              ) : null}
            </div>
          </main>

          {/* Desktop non-modal right Inspector */}
          {showAssetWorkbench && showInspector ? (
            <aside
              aria-label="图片检视面板"
              className="hidden w-80 shrink-0 border-l border-border bg-surface xl:flex xl:flex-col"
            >
              <AssetInspectorBody
                asset={selectedAsset}
                mode={tab === "trash" ? "trash" : "library"}
                purgePolicy={me.purgePolicy}
                delivery={{
                  publicBaseUrl: me.publicBaseUrl,
                  imageTransformsEnabled: Boolean(me.imageTransformsEnabled),
                }}
                copyPreset={copyPreset}
                backdrop={backdrop}
                onBackdropChange={setBackdrop}
                onOpenLightbox={(asset) => setLightboxId(asset.id)}
                onRename={handleRename}
                onTrash={async (asset) => {
                  await handleTrash(asset)
                }}
                onRestore={async (asset) => {
                  await handleRestore(asset)
                }}
                onRequestPurge={(asset) => setPurgeTarget(asset)}
                onCopySuccess={(label) =>
                  pushStudioToast({
                    title: `已复制 ${label}`,
                    tone: "success",
                    timeout: 1800,
                  })
                }
                onCopyError={() =>
                  pushStudioToast({
                    title: "剪贴板写入失败",
                    description: "请使用下方直链输入框手动复制。",
                    tone: "error",
                  })
                }
                onClose={() => setShowInspector(false)}
              />
            </aside>
          ) : null}
        </div>
      </div>

      {/* Mobile/Tablet Inspector Drawer — unmounted on xl+ so modal lock never leaks */}
      {showAssetWorkbench && !isXlUp ? (
        <MobileInspectorDrawer
          open={mobileInspectorOpen}
          onOpenChange={setMobileInspectorOpen}
          asset={selectedAsset}
          mode={tab === "trash" ? "trash" : "library"}
          purgePolicy={me.purgePolicy}
          delivery={{
            publicBaseUrl: me.publicBaseUrl,
            imageTransformsEnabled: Boolean(me.imageTransformsEnabled),
          }}
          copyPreset={copyPreset}
          backdrop={backdrop}
          onBackdropChange={setBackdrop}
          onOpenLightbox={(asset) => {
            setMobileInspectorOpen(false)
            setLightboxId(asset.id)
          }}
          onRename={handleRename}
          onTrash={async (asset) => {
            const ok = await handleTrash(asset)
            if (ok && selectedIdRef.current === asset.id) {
              setMobileInspectorOpen(false)
            }
          }}
          onRestore={async (asset) => {
            const ok = await handleRestore(asset)
            if (ok && selectedIdRef.current === asset.id) {
              setMobileInspectorOpen(false)
            }
          }}
          onRequestPurge={(asset) => {
            setMobileInspectorOpen(false)
            setPurgeTarget(asset)
          }}
          onCopySuccess={(label) =>
            pushStudioToast({
              title: `已复制 ${label}`,
              tone: "success",
              timeout: 1800,
            })
          }
          onCopyError={() =>
            pushStudioToast({
              title: "剪贴板写入失败",
              description: "请使用下方直链输入框手动复制。",
              tone: "error",
            })
          }
        />
      ) : null}

      {/* Full-screen Zoomable Studio Lightbox */}
      {lightboxId ? (
        <Suspense fallback={null}>
          <AssetLightbox
            items={
              pinnedAsset &&
              pinnedAsset.id === lightboxId &&
              !visibleItems.some((item) => item.id === pinnedAsset.id)
                ? [pinnedAsset]
                : visibleItems.filter((item) => item.status !== "PURGE_FAILED")
            }
            assetId={lightboxId}
            backdrop={backdrop}
            onBackdropChange={setBackdrop}
            onSelectAsset={(asset) => {
              setSelectedId(asset.id)
              setLightboxId(asset.id)
            }}
            onClose={() => setLightboxId(null)}
            onCopySuccess={(label) =>
              pushStudioToast({
                title: `已复制 ${label}`,
                tone: "success",
                timeout: 1800,
              })
            }
            onCopyError={() =>
              pushStudioToast({
                title: "剪贴板写入失败",
                tone: "error",
              })
            }
          />
        </Suspense>
      ) : null}

      {/* Batch multi-select floating glass action bar */}
      {showAssetWorkbench ? (
        <BatchActionBar
          mode={tab === "trash" ? "trash" : "library"}
          selectedCount={effectiveCheckedIds.size}
          selectablePageCount={selectableVisibleIds.size}
          copyPresetLabel={getCopyPresetShortLabel(copyPreset.active)}
          busy={batchBusy}
          inspectorOffset={showAssetWorkbench && showInspector}
          onSelectAllPage={() => {
            setCheckedIds(new Set(selectableVisibleIds))
          }}
          onClearSelection={() => {
            setCheckedIds(new Set())
            lastCheckedIdRef.current = null
          }}
          onBatchCopy={() => void handleBatchCopy()}
          onBatchTrash={() => void handleBatchTrash()}
          onBatchRestore={() => void handleBatchRestore()}
        />
      ) : null}

      {/* External URL Fetch-to-R2 Import Dialog */}
      <ImportUrlDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onImported={({ asset, deduplicated }) => {
          pushStudioToast({
            title: deduplicated
              ? `已秒传复用「${asset.displayName}」`
              : `已转存「${asset.displayName}」至 R2`,
            tone: "success",
          })
          setTab("library")
          setSearchInput("")
          setDebouncedQuery("")
          setMimeFilter("")
          setPage(1)
          setPinnedAsset(asset)
          setSelectedId(asset.id)
          if (!isXlUp) setMobileInspectorOpen(true)
          else setShowInspector(true)
          void loadAssetsRef.current()
          void loadStatsRef.current()
        }}
      />

      {/* Lazy R2 Storage Overview Dialog */}
      {storageDialogOpen ? (
        <Suspense fallback={null}>
          <StorageOverviewDialog
            open={storageDialogOpen}
            onOpenChange={setStorageDialogOpen}
            stats={stats}
            loading={statsLoading}
            error={statsError}
            delivery={{
              publicBaseUrl: me.publicBaseUrl,
              imageTransformsEnabled: Boolean(me.imageTransformsEnabled),
            }}
            onRefresh={() => void loadStatsRef.current()}
            onOpenTrash={() => switchTab("trash")}
            onSelectAsset={(asset) => {
              setTab("library")
              setSearchInput("")
              setDebouncedQuery("")
              setMimeFilter("")
              setPage(1)
              setPinnedAsset(asset)
              setSelectedId(asset.id)
              if (!isXlUp) setMobileInspectorOpen(true)
              else setShowInspector(true)
            }}
          />
        </Suspense>
      ) : null}

      {/* Global Drag Overlay & Persistent Upload Queue HUD */}
      <GlobalDropOverlay visible={draggingFiles} />
      <UploadQueueHud
        items={uploadQueue}
        inspectorOffset={showAssetWorkbench && showInspector}
        onRetry={startUploadItem}
        onDismissItem={handleDismissUploadItem}
        onClearFinished={handleClearFinishedUploads}
        onSelectAsset={(asset) => {
          if (asset.status !== "ACTIVE") return
          setTab("library")
          setSearchInput("")
          setDebouncedQuery("")
          setPage(1)
          setPinnedAsset(asset)
          setSelectedId(asset.id)
          if (!isXlUp) {
            setMobileInspectorOpen(true)
          } else {
            setShowInspector(true)
          }
        }}
        onCopied={(label) =>
          pushStudioToast({
            title: `已复制 ${label}`,
            tone: "success",
            timeout: 1800,
          })
        }
        onCopyError={() =>
          pushStudioToast({
            title: "剪贴板写入失败",
            description: "可点击文件名在检视面板中手动复制直链。",
            tone: "error",
          })
        }
      />

      {/* Standalone Permanent Purge Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(purgeTarget)}
        title={
          purgeTarget?.status === "PURGE_FAILED"
            ? "重试彻底删除该图片？"
            : "确认彻底删除该图片？"
        }
        description="此操作不可逆：将永久移除 R2 原图并写入墓碑记录，所有引用该直链的外部页面将失效。"
        detail={
          purgeTarget
            ? `${purgeTarget.displayName} (v${purgeTarget.version} · ${purgeTarget.objectKey})`
            : undefined
        }
        confirmLabel={
          purgeTarget?.status === "PURGE_FAILED" ? "重试彻底删除" : "确认彻底删除"
        }
        tone="danger"
        busy={purging}
        onConfirm={handleConfirmPurge}
        onOpenChange={(open) => {
          if (!open) setPurgeTarget(null)
        }}
      />
    </div>
  )
}

export function App() {
  return (
    <StudioToastProvider>
      <StudioApp />
    </StudioToastProvider>
  )
}
