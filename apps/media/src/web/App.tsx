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
  type MediaGcStatus,
  type MediaPoolDto,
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
  Layers,
  LayoutGrid,
  Link2,
  List,
  LoaderCircle,
  Lock,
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
  attachAdminObjectToPool,
  batchRestoreAdminAssets,
  batchTrashAdminAssets,
  batchUnlinkAdminAssets,
  fetchAdminAssets,
  fetchGcStatus,
  fetchMe,
  fetchPools,
  fetchStorageStats,
  renameAdminAsset,
  restoreAdminAsset,
  trashAdminAsset,
  triggerGcRun,
  unlinkAdminAsset,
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
import { UploadPreprocessPopover } from "./components/UploadPreprocessPopover"
import {
  EmptyLightTableDropzone,
  GlobalDropOverlay,
  UploadQueueHud,
  type UploadQueueItem,
} from "./components/UploadHud"
import {
  preprocessImageForUpload,
  useUploadPreprocessSettings,
} from "./image-preprocess"
import { summarizeBatchUnlinkSelection } from "./image-preprocess-utils"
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
  getAssetSelectionKey,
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
  { key: "tokens", label: "Token 与资产池", icon: KeyRound },
  { key: "guides", label: "接入指南", icon: BookOpen },
]

function applyAssetUpdateToQueue(
  queue: UploadQueueItem[],
  incoming: MediaAssetDto,
  nextRemoved: "trashed" | "unlinked" | undefined
): UploadQueueItem[] {
  const incomingPool = incoming.pool ?? "default"
  return queue.map((row) => {
    if (row.asset?.id !== incoming.id || row.pool !== incomingPool) return row
    if (row.assetRemoved === "unlinked") return row
    if (incoming.version < row.asset.version) return row
    if (nextRemoved === "unlinked") {
      return { ...row, asset: undefined, assetRemoved: "unlinked" }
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
  const {
    settings: preprocessSettings,
    updateSettings: updatePreprocessSettings,
  } = useUploadPreprocessSettings()
  const preprocessSettingsRef = useRef(preprocessSettings)
  preprocessSettingsRef.current = preprocessSettings
  const isMdUp = useMediaQuery("(min-width: 48rem)")
  const isXlUp = useMediaQuery("(min-width: 80rem)")

  const [me, setMe] = useState<AdminMeResponse | null>(null)
  const maxFileSizeRef = useRef<number | undefined>(undefined)
  maxFileSizeRef.current = me?.maxFileSize
  const [authError, setAuthError] = useState<string | null>(null)
  const [tab, setTab] = useState<TabKey>("library")

  // Dynamic pools state (null = "全部原图" global deduplicated view)
  const [pools, setPools] = useState<MediaPoolDto[]>([])
  const [activePool, setActivePool] = useState<string | null>(null)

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
  const [inspectorRefreshNonce, setInspectorRefreshNonce] = useState(0)

  // Storage overview, GC status & URL import modal
  const [stats, setStats] = useState<MediaStorageStats | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [gcStatus, setGcStatus] = useState<MediaGcStatus | null>(null)
  const [gcLoading, setGcLoading] = useState(false)
  const [gcRunning, setGcRunning] = useState(false)
  const [gcError, setGcError] = useState<string | null>(null)
  const [storageDialogOpen, setStorageDialogOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)

  // Selection, multi-select batch state, pinned uploaded asset fallback, lightbox & unlink confirm
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const selectedKeyRef = useRef<string | null>(selectedKey)
  selectedKeyRef.current = selectedKey
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set())
  const lastCheckedKeyRef = useRef<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [pinnedAsset, setPinnedAsset] = useState<MediaAssetDto | null>(null)
  const [lightboxId, setLightboxId] = useState<string | null>(null)
  const [unlinkTarget, setUnlinkTarget] = useState<MediaAssetDto | null>(null)
  const [unlinking, setUnlinking] = useState(false)
  const [batchUnlinkConfirm, setBatchUnlinkConfirm] = useState<
    | {
        mode: "selected"
        items: MediaAssetDto[]
        uniqueObjectCount: number
        sharedObjectCount: number
        zeroRefObjectCount: number
      }
    | {
        mode: "empty-pool"
        poolName: string
        poolDisplayName: string
        totalCount: number
      }
    | null
  >(null)
  const [batchUnlinking, setBatchUnlinking] = useState(false)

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

  const activePoolObj = useMemo(
    () => (activePool ? (pools.find((p) => p.name === activePool) ?? null) : null),
    [activePool, pools]
  )
  const isExternalPool = activePoolObj?.managedBy === "external"
  const isExternalPoolRef = useRef(isExternalPool)
  isExternalPoolRef.current = isExternalPool

  const writablePools = useMemo(
    () => pools.filter((p) => p.managedBy === "admin"),
    [pools]
  )
  const defaultUploadPool = useMemo(() => {
    if (activePoolObj && activePoolObj.managedBy === "admin") {
      return activePoolObj.name
    }
    return (
      writablePools.find((p) => p.name === "default")?.name ??
      writablePools[0]?.name ??
      "default"
    )
  }, [activePoolObj, writablePools])
  const defaultUploadPoolRef = useRef(defaultUploadPool)
  defaultUploadPoolRef.current = defaultUploadPool

  const defaultUploadPoolLabel = useMemo(() => {
    const found = pools.find((p) => p.name === defaultUploadPool)
    return found ? `${found.displayName} (${found.name})` : defaultUploadPool
  }, [defaultUploadPool, pools])

  const effectiveQuery =
    tab === "library" || tab === "trash" ? debouncedQuery : ""
  const currentViewKey = `${tab}|${activePool ?? "*"}|${effectiveQuery}|${mimeFilter}|${sort}|${page}`
  const currentViewKeyRef = useRef(currentViewKey)
  currentViewKeyRef.current = currentViewKey
  const requestIdRef = useRef(0)
  const statsReqIdRef = useRef(0)
  const poolsReqIdRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const activeTabRef = useRef<TabKey>(tab)
  activeTabRef.current = tab

  useEffect(() => {
    if (isMdUp) setMobileNavOpen(false)
  }, [isMdUp])

  useEffect(() => {
    if (isXlUp) setMobileInspectorOpen(false)
  }, [isXlUp])

  useEffect(() => {
    void fetchMe()
      .then((res) => {
        setMe(res)
        setPools(res.pools)
      })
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

  const loadPools = useCallback(async () => {
    const reqId = ++poolsReqIdRef.current
    try {
      const next = await fetchPools()
      if (reqId !== poolsReqIdRef.current) return
      setPools(next)
    } catch {
      // Keep previous pool metadata on transient refresh error
    }
  }, [])

  const loadPoolsRef = useRef(loadPools)
  loadPoolsRef.current = loadPools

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
  const gcReqIdRef = useRef(0)

  const loadGcStatus = useCallback(async () => {
    const reqId = ++gcReqIdRef.current
    setGcLoading(true)
    setGcError(null)
    try {
      const next = await fetchGcStatus()
      if (reqId !== gcReqIdRef.current) return
      setGcStatus(next)
    } catch (err) {
      if (reqId !== gcReqIdRef.current) return
      setGcError(formatMediaError(err, "获取 GC 状态失败"))
    } finally {
      if (reqId === gcReqIdRef.current) {
        setGcLoading(false)
      }
    }
  }, [])

  const loadGcStatusRef = useRef(loadGcStatus)
  loadGcStatusRef.current = loadGcStatus

  useEffect(() => {
    if (me && storageDialogOpen) {
      void loadGcStatus()
    }
  }, [loadGcStatus, me, storageDialogOpen])

  useEffect(() => {
    if (me) {
      void loadStats()
    }
  }, [loadStats, me])

  useEffect(() => {
    setCheckedKeys(new Set())
    lastCheckedKeyRef.current = null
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
      const viewKey = `${tab}|${activePool ?? "*"}|${effectiveQuery}|${mimeFilter}|${sort}|${page}`

      setLoading(true)
      setLoadError(null)
      try {
        const res = await fetchAdminAssets(
          {
            pool: activePool,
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
    [activePool, effectiveQuery, mimeFilter, page, sort, tab]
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

  const isGlobalObjectView = tab === "library" && activePool === null

  const selectableVisibleKeys = useMemo(() => {
    if (isExternalPool) return new Set<string>()
    return new Set(
      visibleItems
        .filter((item) => tab !== "trash" || item.poolManagedBy !== "external")
        .map((item) => getAssetSelectionKey(item, isGlobalObjectView))
    )
  }, [isExternalPool, isGlobalObjectView, tab, visibleItems])

  const effectiveCheckedKeys = useMemo(() => {
    if (checkedKeys.size === 0) return checkedKeys
    const next = new Set<string>()
    for (const key of checkedKeys) {
      if (selectableVisibleKeys.has(key)) next.add(key)
    }
    return next.size === checkedKeys.size ? checkedKeys : next
  }, [checkedKeys, selectableVisibleKeys])

  useEffect(() => {
    setCheckedKeys((curr) => {
      if (curr.size === 0) return curr
      const next = new Set<string>()
      for (const key of curr) {
        if (selectableVisibleKeys.has(key)) next.add(key)
      }
      return next.size === curr.size ? curr : next
    })
    if (
      lastCheckedKeyRef.current &&
      !selectableVisibleKeys.has(lastCheckedKeyRef.current)
    ) {
      lastCheckedKeyRef.current = null
    }
  }, [selectableVisibleKeys])

  const selectedFromList = useMemo(
    () =>
      selectedKey
        ? (visibleItems.find(
            (item) =>
              getAssetSelectionKey(item, isGlobalObjectView) === selectedKey
          ) ?? null)
        : null,
    [isGlobalObjectView, selectedKey, visibleItems]
  )
  const selectedAsset =
    selectedFromList ??
    (pinnedAsset &&
    getAssetSelectionKey(pinnedAsset, isGlobalObjectView) === selectedKey &&
    tab === "library"
      ? pinnedAsset
      : null)

  useEffect(() => {
    if (
      selectedFromList &&
      pinnedAsset &&
      getAssetSelectionKey(selectedFromList, isGlobalObjectView) ===
        getAssetSelectionKey(pinnedAsset, isGlobalObjectView)
    ) {
      setPinnedAsset(null)
    }
  }, [isGlobalObjectView, pinnedAsset, selectedFromList])

  useEffect(() => {
    if (selectedKey && viewMatchesLoaded && !selectedAsset) {
      setSelectedKey(null)
      setMobileInspectorOpen(false)
    }
  }, [selectedAsset, selectedKey, viewMatchesLoaded])

  const lightboxItems = useMemo(() => {
    if (
      pinnedAsset &&
      pinnedAsset.id === lightboxId &&
      !visibleItems.some((item) => item.id === pinnedAsset.id)
    ) {
      return [pinnedAsset]
    }
    const seen = new Set<string>()
    const deduped: MediaAssetDto[] = []
    for (const item of visibleItems) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      deduped.push(item)
    }
    return deduped
  }, [lightboxId, pinnedAsset, visibleItems])

  // Upload queue execution with synchronous deduplication & pool binding
  const startUploadItem = useCallback((item: UploadQueueItem) => {
    if (activeUploadIdsRef.current.has(item.id)) return
    activeUploadIdsRef.current.add(item.id)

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
        const processed = await preprocessImageForUpload(
          item.file,
          preprocessSettingsRef.current,
          { maxBytes: maxFileSizeRef.current }
        )
        const { asset, deduplicated } = await uploadAdminFile(
          processed.file,
          item.pool
        )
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
            void loadPoolsRef.current()
            setInspectorRefreshNonce((n) => n + 1)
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
      if (isExternalPoolRef.current) {
        pushStudioToast({
          title: "外部托管池仅支持只读浏览",
          description: "请切换到其他可写资产池后再上传图片。",
          tone: "error",
        })
        return
      }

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

      const targetPool = defaultUploadPoolRef.current
      const nextItems: UploadQueueItem[] = valid.map((file) => ({
        id: `${file.name}-${file.lastModified}-${crypto.randomUUID()}`,
        pool: targetPool,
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
      if (hasActiveModalOrMenu() || isExternalPoolRef.current) return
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
        setCheckedKeys((curr) => (curr.size > 0 ? new Set() : curr))
        lastCheckedKeyRef.current = null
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
    setSelectedKey(getAssetSelectionKey(asset, isGlobalObjectView))
    if (options?.openInspector) {
      if (!isXlUp) {
        setMobileInspectorOpen(true)
      } else if (!showInspector) {
        setShowInspector(true)
      }
    }
  }

  function selectPool(
    nextPool: string | null,
    options?: { targetTab?: TabKey }
  ) {
    setActivePool(nextPool)
    if (options?.targetTab) {
      setTab(options.targetTab)
    } else if (tab !== "library" && tab !== "trash") {
      setTab("library")
    }
    setPage(1)
    setSelectedKey(null)
    setCheckedKeys(new Set())
    lastCheckedKeyRef.current = null
    setPinnedAsset(null)
    setLightboxId(null)
    setMobileInspectorOpen(false)
    setMobileNavOpen(false)
  }

  async function handleRename(
    asset: MediaAssetDto,
    nextName: string
  ): Promise<boolean> {
    const poolName = asset.pool ?? activePool
    if (!poolName) return false
    try {
      const updated = await renameAdminAsset(poolName, asset.id, nextName)
      const updatedKey = getAssetSelectionKey(updated)
      setItems((curr) =>
        curr.map((row) =>
          getAssetSelectionKey(row) === updatedKey &&
          updated.version >= row.version
            ? updated
            : row
        )
      )
      setPinnedAsset((curr) =>
        curr &&
        getAssetSelectionKey(curr) === updatedKey &&
        updated.version >= curr.version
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
      setInspectorRefreshNonce((n) => n + 1)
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
    const poolName = asset.pool ?? activePool
    if (!poolName) return false
    try {
      const restored = await restoreAdminAsset(poolName, asset.id)
      const restoredKey = getAssetSelectionKey({ ...asset, pool: poolName })
      if (activeTabRef.current === "trash") {
        setItems((curr) =>
          curr.filter((row) => getAssetSelectionKey(row) !== restoredKey)
        )
        setTotal((curr) => Math.max(0, curr - 1))
      }
      setUploadQueue((curr) =>
        applyAssetUpdateToQueue(curr, restored, undefined)
      )
      setInspectorRefreshNonce((n) => n + 1)
      pushStudioToast({
        title: `已恢复「${asset.displayName}」`,
        tone: "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      void loadPoolsRef.current()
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
    const poolName = asset.pool ?? activePool
    if (!poolName) return false
    try {
      const trashed = await trashAdminAsset(poolName, asset.id)
      const trashedKey = getAssetSelectionKey({ ...asset, pool: poolName })
      if (activeTabRef.current === "library" && activePool !== null) {
        setItems((curr) =>
          curr.filter((row) => getAssetSelectionKey(row) !== trashedKey)
        )
        setTotal((curr) => Math.max(0, curr - 1))
        setPinnedAsset((curr) =>
          curr && getAssetSelectionKey(curr) === trashedKey ? null : curr
        )
      }
      setUploadQueue((curr) =>
        applyAssetUpdateToQueue(curr, trashed, "trashed")
      )
      setInspectorRefreshNonce((n) => n + 1)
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
      void loadPoolsRef.current()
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
    if (isExternalPool) return
    const assetKey = getAssetSelectionKey(asset, isGlobalObjectView)
    const prevAnchorKey = lastCheckedKeyRef.current
    const anchorIndex = prevAnchorKey
      ? visibleItems.findIndex(
          (item) =>
            getAssetSelectionKey(item, isGlobalObjectView) === prevAnchorKey
        )
      : -1
    const snapshotItems = visibleItems
    const currentTab = tab
    const globalViewSnapshot = isGlobalObjectView

    lastCheckedKeyRef.current = assetKey

    setCheckedKeys((curr) => {
      const next = new Set(curr)
      if (shiftKey && anchorIndex >= 0 && anchorIndex < snapshotItems.length) {
        const start = Math.min(anchorIndex, index)
        const end = Math.max(anchorIndex, index)
        const shouldSelect = !curr.has(assetKey)
        for (let i = start; i <= end; i += 1) {
          const target = snapshotItems[i]
          if (!target) continue
          if (currentTab === "trash" && target.poolManagedBy === "external") {
            continue
          }
          const k = getAssetSelectionKey(target, globalViewSnapshot)
          if (shouldSelect) next.add(k)
          else next.delete(k)
        }
      } else if (next.has(assetKey)) {
        next.delete(assetKey)
      } else {
        next.add(assetKey)
      }
      return next
    })
  }

  async function handleBatchCopy() {
    const selectedAssets = visibleItems.filter((item) =>
      effectiveCheckedKeys.has(getAssetSelectionKey(item, isGlobalObjectView))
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
    if (!activePool || isExternalPool || batchBusy) return
    const ids = visibleItems
      .filter((item) => effectiveCheckedKeys.has(getAssetSelectionKey(item)))
      .map((item) => item.id)
    if (ids.length === 0) return
    const snapshotViewKey = currentViewKeyRef.current
    setBatchBusy(true)
    try {
      const res = await batchTrashAdminAssets(activePool, ids)
      const trashedKeys = new Set(
        res.succeeded.map((a) => getAssetSelectionKey(a))
      )
      if (currentViewKeyRef.current === snapshotViewKey) {
        setItems((curr) =>
          curr.filter((row) => !trashedKeys.has(getAssetSelectionKey(row)))
        )
        setTotal((curr) => Math.max(0, curr - res.succeeded.length))
        setCheckedKeys((curr) => {
          if (curr.size === 0 || trashedKeys.size === 0) return curr
          const next = new Set(curr)
          for (const k of trashedKeys) next.delete(k)
          return next.size === curr.size ? curr : next
        })
        if (
          lastCheckedKeyRef.current &&
          trashedKeys.has(lastCheckedKeyRef.current)
        ) {
          lastCheckedKeyRef.current = null
        }
        if (
          selectedKeyRef.current &&
          trashedKeys.has(selectedKeyRef.current)
        ) {
          setSelectedKey(null)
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
      setInspectorRefreshNonce((n) => n + 1)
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
      void loadPoolsRef.current()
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
    if (isExternalPool || batchBusy) return
    const selectedItems = visibleItems.filter(
      (item) =>
        effectiveCheckedKeys.has(getAssetSelectionKey(item)) &&
        item.poolManagedBy !== "external"
    )
    if (selectedItems.length === 0) return

    // Group by pool so mixed-pool selections in global Trash restore cleanly
    const idsByPool = new Map<string, string[]>()
    for (const item of selectedItems) {
      const p = item.pool ?? activePool ?? "default"
      const list = idsByPool.get(p) ?? []
      list.push(item.id)
      idsByPool.set(p, list)
    }

    const snapshotViewKey = currentViewKeyRef.current
    setBatchBusy(true)
    try {
      const allSucceeded: MediaAssetDto[] = []
      let totalFailed = 0
      for (const [poolName, ids] of idsByPool) {
        const res = await batchRestoreAdminAssets(poolName, ids)
        allSucceeded.push(...res.succeeded)
        totalFailed += res.failed.length
      }

      const restoredKeys = new Set(
        allSucceeded.map((a) => getAssetSelectionKey(a))
      )
      if (currentViewKeyRef.current === snapshotViewKey) {
        setItems((curr) =>
          curr.filter((row) => !restoredKeys.has(getAssetSelectionKey(row)))
        )
        setTotal((curr) => Math.max(0, curr - allSucceeded.length))
        setCheckedKeys((curr) => {
          if (curr.size === 0 || restoredKeys.size === 0) return curr
          const next = new Set(curr)
          for (const k of restoredKeys) next.delete(k)
          return next.size === curr.size ? curr : next
        })
        if (
          lastCheckedKeyRef.current &&
          restoredKeys.has(lastCheckedKeyRef.current)
        ) {
          lastCheckedKeyRef.current = null
        }
      }
      setUploadQueue((curr) => {
        let next = curr
        for (const restored of allSucceeded) {
          next = applyAssetUpdateToQueue(next, restored, undefined)
        }
        return next
      })
      setInspectorRefreshNonce((n) => n + 1)
      pushStudioToast({
        title:
          totalFailed > 0
            ? `批量恢复：${allSucceeded.length} 成功 / ${totalFailed} 失败`
            : `已恢复 ${allSucceeded.length} 张图片`,
        tone: totalFailed > 0 ? "info" : "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      void loadPoolsRef.current()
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

  function handleRequestBatchUnlinkSelected() {
    if (isExternalPool || batchBusy || batchUnlinking) return
    const selectedItems = visibleItems.filter(
      (item) =>
        effectiveCheckedKeys.has(getAssetSelectionKey(item)) &&
        item.poolManagedBy !== "external"
    )
    if (selectedItems.length === 0) return
    const summary = summarizeBatchUnlinkSelection(selectedItems)
    setBatchUnlinkConfirm({
      mode: "selected",
      items: selectedItems,
      uniqueObjectCount: summary.uniqueObjectCount,
      sharedObjectCount: summary.sharedObjectCount,
      zeroRefObjectCount: summary.zeroRefObjectCount,
    })
  }

  function handleRequestEmptyPoolTrash() {
    if (
      !activePoolObj ||
      activePoolObj.managedBy !== "admin" ||
      batchBusy ||
      batchUnlinking
    ) {
      return
    }
    setBatchUnlinkConfirm({
      mode: "empty-pool",
      poolName: activePoolObj.name,
      poolDisplayName: activePoolObj.displayName,
      totalCount: visibleTotal,
    })
  }

  async function handleConfirmBatchUnlink() {
    if (!batchUnlinkConfirm || batchUnlinking) return
    const target = batchUnlinkConfirm
    const snapshotViewKey = currentViewKeyRef.current
    setBatchUnlinking(true)
    setBatchBusy(true)
    try {
      let succeededCount = 0
      let failedCount = 0
      const unlinkedKeys = new Set<string>()
      const unlinkedPairs: Array<{ pool: string; id: string }> = []

      if (target.mode === "selected") {
        const itemsByPool = new Map<
          string,
          Array<{ id: string; expectedVersion: number }>
        >()
        for (const item of target.items) {
          const p = item.pool ?? activePool ?? "default"
          const list = itemsByPool.get(p) ?? []
          list.push({ id: item.id, expectedVersion: item.version })
          itemsByPool.set(p, list)
        }

        for (const [poolName, entries] of itemsByPool) {
          for (let i = 0; i < entries.length; i += 50) {
            const slice = entries.slice(i, i + 50)
            const res = await batchUnlinkAdminAssets(poolName, slice)
            succeededCount += res.succeeded.length
            failedCount += res.failed.length
            for (const row of res.succeeded) {
              unlinkedKeys.add(`${row.pool}:${row.assetId}`)
              unlinkedPairs.push({ pool: row.pool, id: row.assetId })
            }
          }
        }
      } else {
        // Bounded pagination loop for emptying a single admin-managed pool's trash
        const MAX_EMPTY_ROUNDS = 40
        for (let round = 0; round < MAX_EMPTY_ROUNDS; round += 1) {
          const pageRes = await fetchAdminAssets({
            pool: target.poolName,
            status: "trashed",
            page: 1,
            pageSize: 50,
          })
          if (pageRes.items.length === 0) break
          const res = await batchUnlinkAdminAssets(
            target.poolName,
            pageRes.items.map((item) => ({
              id: item.id,
              expectedVersion: item.version,
            }))
          )
          succeededCount += res.succeeded.length
          failedCount += res.failed.length
          for (const row of res.succeeded) {
            unlinkedKeys.add(`${row.pool}:${row.assetId}`)
            unlinkedPairs.push({ pool: row.pool, id: row.assetId })
          }
          // Stop if a round made zero progress to prevent an infinite loop
          if (res.succeeded.length === 0) break
        }
      }

      setBatchUnlinkConfirm(null)
      if (currentViewKeyRef.current === snapshotViewKey) {
        setItems((curr) =>
          curr.filter((row) => !unlinkedKeys.has(getAssetSelectionKey(row)))
        )
        setTotal((curr) => Math.max(0, curr - succeededCount))
        setCheckedKeys((curr) => {
          if (curr.size === 0 || unlinkedKeys.size === 0) return curr
          const next = new Set(curr)
          for (const k of unlinkedKeys) next.delete(k)
          return next.size === curr.size ? curr : next
        })
        if (
          selectedKeyRef.current &&
          unlinkedKeys.has(selectedKeyRef.current)
        ) {
          setSelectedKey(null)
          setPinnedAsset(null)
          setMobileInspectorOpen(false)
        }
      }
      if (unlinkedPairs.length > 0) {
        setUploadQueue((curr) =>
          curr.map((row) =>
            row.asset &&
            unlinkedPairs.some(
              (u) => u.id === row.asset?.id && u.pool === row.pool
            )
              ? { ...row, asset: undefined, assetRemoved: "unlinked" }
              : row
          )
        )
      }
      setInspectorRefreshNonce((n) => n + 1)
      pushStudioToast({
        title:
          failedCount > 0
            ? `批量移除引用完成：${succeededCount} 成功 / ${failedCount} 失败`
            : `已批量移除 ${succeededCount} 条池引用`,
        description: me?.gcEnabled
          ? "零引用物理原图已进入后台 GC 宽限队列。"
          : "零引用物理原图将在开启后台 GC 后自动回收。",
        tone: failedCount > 0 ? "info" : "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      void loadPoolsRef.current()
      if (storageDialogOpen) {
        void loadGcStatusRef.current()
      }
    } catch (err) {
      pushStudioToast({
        title: "批量移除引用失败",
        description: formatMediaError(err),
        tone: "error",
      })
      setBatchUnlinkConfirm(null)
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
    } finally {
      setBatchUnlinking(false)
      setBatchBusy(false)
    }
  }

  async function handleRunGc() {
    if (gcRunning) return
    setGcRunning(true)
    try {
      const res = await triggerGcRun()
      setGcStatus(res.status)
      pushStudioToast({
        title:
          res.purged > 0
            ? `后台回收已清理 ${res.purged} 张零引用原图`
            : "回收巡检完成（暂无已过宽限期的可回收对象）",
        description:
          res.recovered > 0 || res.expired > 0
            ? `恢复上传会话 ${res.recovered} · 清理过期会话 ${res.expired}`
            : undefined,
        tone: res.purged > 0 ? "success" : "info",
      })
      void loadStatsRef.current()
      void loadPoolsRef.current()
    } catch (err) {
      pushStudioToast({
        title: "执行后台回收失败",
        description: formatMediaError(err),
        tone: "error",
      })
    } finally {
      setGcRunning(false)
    }
  }

  async function handleAttachToPool(
    asset: MediaAssetDto,
    targetPool: string
  ): Promise<boolean> {
    try {
      const { asset: attached, alreadyAttached } =
        await attachAdminObjectToPool(asset.id, { pool: targetPool })
      const poolDisplay =
        pools.find((p) => p.name === targetPool)?.displayName ?? targetPool
      pushStudioToast({
        title: alreadyAttached
          ? `「${attached.displayName}」已在「${poolDisplay}」池中`
          : `已将原图引用添加到「${poolDisplay}」池`,
        tone: "success",
      })
      setInspectorRefreshNonce((n) => n + 1)
      void loadPoolsRef.current()
      void loadStatsRef.current()
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current()
      }
      return true
    } catch (err) {
      pushStudioToast({
        title: "添加到目标资产池失败",
        description: formatMediaError(err),
        tone: "error",
      })
      return false
    }
  }

  async function handleConfirmUnlink() {
    if (!unlinkTarget) return
    const poolName = unlinkTarget.pool ?? activePool
    if (!poolName) return
    setUnlinking(true)
    try {
      await unlinkAdminAsset(poolName, unlinkTarget.id, unlinkTarget.version)
      const unlinkedKey = getAssetSelectionKey({
        ...unlinkTarget,
        pool: poolName,
      })
      const unlinkedName = unlinkTarget.displayName
      const unlinkedId = unlinkTarget.id
      const hadOtherRefs = (unlinkTarget.refCount ?? 1) > 1
      const shouldRemoveFromCurrentList =
        activeTabRef.current === "trash" ||
        activePool !== null ||
        !hadOtherRefs
      setUnlinkTarget(null)
      if (shouldRemoveFromCurrentList) {
        setItems((curr) =>
          curr.filter((row) =>
            activePool === null && activeTabRef.current === "library"
              ? row.id !== unlinkedId
              : getAssetSelectionKey(row) !== unlinkedKey
          )
        )
        setTotal((curr) => Math.max(0, curr - 1))
      }
      setUploadQueue((curr) =>
        curr.map((row) =>
          row.asset?.id === unlinkedId && row.pool === poolName
            ? { ...row, asset: undefined, assetRemoved: "unlinked" }
            : row
        )
      )
      if (
        selectedKeyRef.current === unlinkedKey ||
        (!hadOtherRefs && selectedKeyRef.current === unlinkedId)
      ) {
        setSelectedKey(null)
        setPinnedAsset(null)
        setMobileInspectorOpen(false)
      }
      setInspectorRefreshNonce((n) => n + 1)
      pushStudioToast({
        title: `已移除「${unlinkedName}」的池引用`,
        description: hadOtherRefs
          ? "该原图仍有其他资产池引用，R2 原图与直链保持可用。"
          : me?.gcEnabled
            ? "所有池引用已归零，图床后台 GC 将在宽限期后自动回收 R2 原图。"
            : "所有池引用已归零，原图将在开启后台 GC 后回收。",
        tone: "success",
      })
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
      void loadStatsRef.current()
      void loadPoolsRef.current()
    } catch (err) {
      pushStudioToast({
        title: "移除引用失败",
        description: formatMediaError(err),
        tone: "error",
      })
      setUnlinkTarget(null)
      if (activeTabRef.current === "library" || activeTabRef.current === "trash") {
        void loadAssetsRef.current({ invalidateOnError: true })
      }
    } finally {
      setUnlinking(false)
    }
  }

  function switchTab(next: TabKey) {
    setTab(next)
    setSearchInput("")
    setDebouncedQuery("")
    setMimeFilter("")
    setPage(1)
    setSelectedKey(null)
    setCheckedKeys(new Set())
    lastCheckedKeyRef.current = null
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
  const totalUsedBytes = stats
    ? stats.activeBytes + stats.trashedBytes + (stats.gcPendingBytes ?? 0)
    : 0
  const allowBatchTrash = tab === "library" && activePool !== null && !isExternalPool

  const sidebarNavContent = (compact: boolean) => (
    <div className="flex h-full flex-col">
      <div
        className={`flex h-14 shrink-0 items-center border-b border-border ${
          compact ? "justify-center px-2" : "justify-between px-4"
        }`}
      >
        <StudioBrandMark compact={compact} />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <nav aria-label="主导航" className="space-y-1 p-2.5">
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

        {/* Scrollable Pool Filter Navigation (read-only browse; pool CRUD lives in Token & Pools tab) */}
        {!compact ? (
          <div className="flex min-h-0 flex-1 flex-col border-t border-border px-2.5 py-3">
            <div className="flex items-center justify-between px-2 pb-1.5">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-subtle uppercase">
                <Layers className="size-3" />
                资产池 ({pools.length})
              </span>
            </div>

            <div className="space-y-0.5 overflow-y-auto pr-0.5">
              <button
                type="button"
                onClick={() => selectPool(null)}
                aria-current={
                  showAssetWorkbench && activePool === null ? "true" : undefined
                }
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                  showAssetWorkbench && activePool === null
                    ? "bg-surface font-semibold text-fg ring-1 ring-border-strong"
                    : "text-muted hover:bg-surface/60 hover:text-fg"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Layers
                    className={`size-3.5 shrink-0 ${
                      showAssetWorkbench && activePool === null
                        ? "text-accent"
                        : ""
                    }`}
                  />
                  <span className="truncate">全部原图</span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-subtle tabular-nums">
                  {stats
                    ? tab === "trash"
                      ? stats.trashedCount
                      : stats.activeCount
                    : "—"}
                </span>
              </button>

              {pools.map((pool) => {
                const isSelected = showAssetWorkbench && activePool === pool.name
                const count =
                  tab === "trash"
                    ? (pool.trashedCount ?? 0)
                    : (pool.activeCount ?? 0)
                const isExt = pool.managedBy === "external"

                return (
                  <button
                    key={pool.name}
                    type="button"
                    onClick={() => selectPool(pool.name)}
                    title={`${pool.displayName} (${pool.name})${isExt ? " · 外部托管只读" : ""}`}
                    aria-current={isSelected ? "true" : undefined}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                      isSelected
                        ? "bg-surface font-semibold text-fg ring-1 ring-border-strong"
                        : "text-muted hover:bg-surface/60 hover:text-fg"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {isExt ? (
                        <Lock className="size-3 shrink-0 text-warning" />
                      ) : (
                        <span
                          className={`size-1.5 shrink-0 rounded-full ${
                            isSelected ? "bg-accent" : "bg-border-strong"
                          }`}
                        />
                      )}
                      <span className="truncate">{pool.displayName}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-subtle tabular-nums">
                      {count}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>

      <div className="shrink-0 space-y-3 border-t border-border p-3">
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
                        totalUsedBytes > 0 ? 3 : 0,
                        Math.min(
                          100,
                          (totalUsedBytes /
                            (stats.quotaBytes || 10 * 1024 * 1024 * 1024)) *
                            100
                        )
                      )}%`
                    : "0%",
                }}
              />
            </div>
            <p className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-muted tabular-nums">
              <span>{stats ? formatBytes(totalUsedBytes) : "统计中…"}</span>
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

      {/* Mobile navigation drawer */}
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
                  切换媒体库、资产池、回收站、API Tokens 与接入指南
                </Drawer.Description>
                {sidebarNavContent(false)}
              </Drawer.Popup>
            </Drawer.Viewport>
          </Drawer.Portal>
        </Drawer.Root>
      ) : null}

      {/* Main studio area */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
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

            {showAssetWorkbench ? (
              <span
                className={`hidden items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium sm:inline-flex ${
                  isExternalPool
                    ? "bg-warning-soft text-warning"
                    : "bg-surface-subtle text-muted ring-1 ring-border"
                }`}
              >
                {isExternalPool ? <Lock className="size-2.5" /> : null}
                <span>
                  {activePoolObj ? activePoolObj.displayName : "全部原图"}
                </span>
                {viewMatchesLoaded ? (
                  <span className="font-mono tabular-nums">
                    · {visibleTotal}
                  </span>
                ) : null}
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

          {/* Right studio controls + Upload CTA */}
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
                  onClick={() => {
                    void loadAssetsRef.current()
                    void loadPoolsRef.current()
                    setInspectorRefreshNonce((n) => n + 1)
                  }}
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
              disabled={isExternalPool}
              onClick={() => setImportDialogOpen(true)}
              title={
                isExternalPool
                  ? "外部托管池仅支持只读浏览，请切换至其他池转存"
                  : `从外部图片 URL 转存至「${defaultUploadPoolLabel}」`
              }
              aria-label="外链 URL 转存"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 text-xs font-medium text-fg transition hover:border-accent hover:text-accent focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Link2 className="size-3.5" />
              <span className="hidden sm:inline">转存</span>
            </button>

            <UploadPreprocessPopover
              settings={preprocessSettings}
              onChange={updatePreprocessSettings}
            />

            <button
              type="button"
              disabled={isExternalPool}
              onClick={() => fileInputRef.current?.click()}
              title={
                isExternalPool
                  ? "外部托管池仅支持只读浏览，请切换至其他池上传"
                  : `上传图片至「${defaultUploadPoolLabel}」`
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary-bg px-3 text-xs font-medium text-primary-fg transition hover:bg-primary-hover focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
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

        {/* Workbench split */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="relative flex min-w-0 flex-1 flex-col overflow-y-auto px-4 py-5 sm:px-6 lg:px-8">
            <div className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col">
              {showAssetWorkbench ? (
                <>
                  {/* External pool read-only notice in Library view */}
                  {tab === "library" && isExternalPool && activePoolObj ? (
                    <div className="mb-4 flex items-start gap-3 rounded-xl border border-warning/35 bg-warning-soft p-3 text-xs leading-relaxed text-warning">
                      <Lock className="mt-0.5 size-4 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <span className="font-semibold">
                          外部托管池「{activePoolObj.displayName}」（只读）
                        </span>
                        <span className="ml-1.5 text-fg/80">
                          该池的图片上传、重命名、回收站与引用移除均由绑定的外部系统（如博客服务端）通过专属 Token 控制；管理台仅提供浏览、跨池引用查看与复制直链。
                        </span>
                      </div>
                    </div>
                  ) : null}

                  {/* Format filter, compact/mobile pool selector & sort sub-bar */}
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {sidebarCollapsed || !isMdUp ? (
                        <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs text-muted">
                          <Layers className="size-3.5 text-accent" />
                          <span className="sr-only">选择资产池</span>
                          <select
                            value={activePool ?? ""}
                            onChange={(e) =>
                              selectPool(e.target.value || null)
                            }
                            aria-label="选择资产池"
                            className="bg-transparent text-xs font-medium text-fg outline-none"
                          >
                            <option value="" className="bg-surface text-fg">
                              全部原图
                            </option>
                            {pools.map((p) => (
                              <option
                                key={p.name}
                                value={p.name}
                                className="bg-surface text-fg"
                              >
                                {p.displayName}
                                {p.managedBy === "external" ? " (只读)" : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : null}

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
                          targetPoolLabel={
                            activePoolObj
                              ? activePoolObj.displayName
                              : defaultUploadPoolLabel
                          }
                          readOnlyMessage={
                            isExternalPool
                              ? "该资产池由外部系统托管（只读），请通过对应外部系统上传和管理图片。"
                              : undefined
                          }
                          onPickFiles={
                            isExternalPool
                              ? undefined
                              : () => fileInputRef.current?.click()
                          }
                        />
                      )
                    ) : (
                      <>
                        <AssetCanvas
                          items={visibleItems}
                          selectedKey={selectedKey}
                          checkedKeys={effectiveCheckedKeys}
                          isGlobalObjectView={isGlobalObjectView}
                          allowTrash={allowBatchTrash}
                          showPoolBadge={isGlobalObjectView}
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
                          onToggleCheck={
                            isExternalPool ? undefined : handleToggleCheck
                          }
                          onOpenLightbox={(asset) => {
                            setPinnedAsset(null)
                            setSelectedKey(
                              getAssetSelectionKey(asset, isGlobalObjectView)
                            )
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
                          onTrash={
                            allowBatchTrash
                              ? (asset) => void handleTrash(asset)
                              : undefined
                          }
                        />

                        {showFilmstrip && effectiveCheckedKeys.size === 0 ? (
                          <FilmstripBar
                            items={visibleItems}
                            selectedKey={selectedKey}
                            isGlobalObjectView={isGlobalObjectView}
                            delivery={{
                              publicBaseUrl: me.publicBaseUrl,
                              imageTransformsEnabled: Boolean(
                                me.imageTransformsEnabled
                              ),
                            }}
                            onSelect={(asset) => {
                              setPinnedAsset(null)
                              setSelectedKey(
                                getAssetSelectionKey(asset, isGlobalObjectView)
                              )
                            }}
                            onOpenLightbox={(asset) => {
                              setPinnedAsset(null)
                              setSelectedKey(
                                getAssetSelectionKey(asset, isGlobalObjectView)
                              )
                              setLightboxId(asset.id)
                            }}
                          />
                        ) : null}
                      </>
                    )
                  ) : (
                    <TrashView
                      items={visibleItems}
                      selectedKey={selectedKey}
                      checkedKeys={effectiveCheckedKeys}
                      gcEnabled={me.gcEnabled}
                      activePoolObj={activePoolObj}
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
                      onToggleCheck={
                        isExternalPool ? undefined : handleToggleCheck
                      }
                      onRestore={(asset) => void handleRestore(asset)}
                      onRequestUnlink={(asset) => setUnlinkTarget(asset)}
                      onRequestEmptyPoolTrash={handleRequestEmptyPoolTrash}
                      emptyingPoolTrash={batchUnlinking}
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
                      加载 Token 与资产池…
                    </div>
                  }
                >
                  <TokenPanel
                    pools={pools}
                    initialPoolFilter={activePool}
                    onPoolSaved={(saved, isNew) => {
                      setPools((curr) =>
                        isNew
                          ? [...curr.filter((p) => p.name !== saved.name), saved]
                          : curr.map((p) =>
                              p.name === saved.name ? { ...p, ...saved } : p
                            )
                      )
                      void loadPoolsRef.current()
                      void loadStatsRef.current()
                      setInspectorRefreshNonce((n) => n + 1)
                    }}
                    onPoolDeleted={(deletedName) => {
                      setPools((curr) =>
                        curr.filter((p) => p.name !== deletedName)
                      )
                      if (activePool === deletedName) {
                        setActivePool(null)
                      }
                      void loadPoolsRef.current()
                      void loadStatsRef.current()
                      setInspectorRefreshNonce((n) => n + 1)
                    }}
                    onJumpToPool={(poolName) =>
                      selectPool(poolName, { targetTab: "library" })
                    }
                  />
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
                isGlobalObjectView={isGlobalObjectView}
                pools={pools}
                refreshNonce={inspectorRefreshNonce}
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
                onRequestUnlink={(asset) => setUnlinkTarget(asset)}
                onAttachToPool={handleAttachToPool}
                onJumpToPool={(poolName) => selectPool(poolName)}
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

      {/* Mobile/Tablet Inspector Drawer */}
      {showAssetWorkbench && !isXlUp ? (
        <MobileInspectorDrawer
          open={mobileInspectorOpen}
          onOpenChange={setMobileInspectorOpen}
          asset={selectedAsset}
          mode={tab === "trash" ? "trash" : "library"}
          isGlobalObjectView={isGlobalObjectView}
          pools={pools}
          refreshNonce={inspectorRefreshNonce}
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
            if (
              ok &&
              !isGlobalObjectView &&
              selectedKeyRef.current === getAssetSelectionKey(asset)
            ) {
              setMobileInspectorOpen(false)
            }
          }}
          onRestore={async (asset) => {
            const ok = await handleRestore(asset)
            if (
              ok &&
              !isGlobalObjectView &&
              selectedKeyRef.current === getAssetSelectionKey(asset)
            ) {
              setMobileInspectorOpen(false)
            }
          }}
          onRequestUnlink={(asset) => {
            setMobileInspectorOpen(false)
            setUnlinkTarget(asset)
          }}
          onAttachToPool={handleAttachToPool}
          onJumpToPool={(poolName) => selectPool(poolName)}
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
            items={lightboxItems}
            assetId={lightboxId}
            backdrop={backdrop}
            onBackdropChange={setBackdrop}
            onSelectAsset={(asset) => {
              setSelectedKey(getAssetSelectionKey(asset, isGlobalObjectView))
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
          selectedCount={effectiveCheckedKeys.size}
          selectablePageCount={selectableVisibleKeys.size}
          copyPresetLabel={getCopyPresetShortLabel(copyPreset.active)}
          busy={batchBusy}
          allowBatchTrash={allowBatchTrash}
          inspectorOffset={showAssetWorkbench && showInspector}
          onSelectAllPage={() => {
            setCheckedKeys(new Set(selectableVisibleKeys))
          }}
          onClearSelection={() => {
            setCheckedKeys(new Set())
            lastCheckedKeyRef.current = null
          }}
          onBatchCopy={() => void handleBatchCopy()}
          onBatchTrash={() => void handleBatchTrash()}
          onBatchRestore={() => void handleBatchRestore()}
          onBatchUnlink={handleRequestBatchUnlinkSelected}
        />
      ) : null}

      {/* External URL Fetch-to-R2 Import Dialog */}
      <ImportUrlDialog
        open={importDialogOpen}
        pools={pools}
        defaultPool={defaultUploadPool}
        onOpenChange={setImportDialogOpen}
        onImported={({ asset, deduplicated }) => {
          const importedPool = asset.pool ?? defaultUploadPool
          pushStudioToast({
            title: deduplicated
              ? `已秒传复用「${asset.displayName}」`
              : `已转存「${asset.displayName}」至「${importedPool}」池`,
            tone: "success",
          })
          setTab("library")
          setActivePool(importedPool)
          setSearchInput("")
          setDebouncedQuery("")
          setMimeFilter("")
          setPage(1)
          setPinnedAsset(asset)
          setSelectedKey(getAssetSelectionKey(asset))
          if (!isXlUp) setMobileInspectorOpen(true)
          else setShowInspector(true)
          void loadAssetsRef.current()
          void loadStatsRef.current()
          void loadPoolsRef.current()
          setInspectorRefreshNonce((n) => n + 1)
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
            gcStatus={gcStatus}
            gcLoading={gcLoading}
            gcRunning={gcRunning}
            gcError={gcError}
            delivery={{
              publicBaseUrl: me.publicBaseUrl,
              imageTransformsEnabled: Boolean(me.imageTransformsEnabled),
            }}
            onRefresh={() => {
              void loadStatsRef.current()
              void loadGcStatusRef.current()
            }}
            onRunGc={() => void handleRunGc()}
            onOpenTrash={() => switchTab("trash")}
            onSelectPool={(poolName) =>
              selectPool(poolName, { targetTab: "library" })
            }
            onSelectAsset={(asset) => {
              setTab("library")
              setActivePool(null)
              setSearchInput("")
              setDebouncedQuery("")
              setMimeFilter("")
              setPage(1)
              setPinnedAsset(asset)
              setSelectedKey(getAssetSelectionKey(asset, true))
              if (!isXlUp) setMobileInspectorOpen(true)
              else setShowInspector(true)
            }}
          />
        </Suspense>
      ) : null}

      {/* Global Drag Overlay & Persistent Upload Queue HUD */}
      <GlobalDropOverlay
        visible={draggingFiles}
        targetPoolLabel={defaultUploadPoolLabel}
      />
      <UploadQueueHud
        items={uploadQueue}
        inspectorOffset={showAssetWorkbench && showInspector}
        onRetry={startUploadItem}
        onDismissItem={handleDismissUploadItem}
        onClearFinished={handleClearFinishedUploads}
        onSelectAsset={(asset) => {
          if (asset.status !== "ACTIVE") return
          setTab("library")
          if (asset.pool) setActivePool(asset.pool)
          setSearchInput("")
          setDebouncedQuery("")
          setPage(1)
          setPinnedAsset(asset)
          setSelectedKey(getAssetSelectionKey(asset))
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

      {/* Pool Reference Unlink Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(unlinkTarget)}
        title={
          unlinkTarget && (unlinkTarget.refCount ?? 1) > 1
            ? `确认移除「${unlinkTarget.poolDisplayName ?? unlinkTarget.pool}」池引用？`
            : "确认移除最后一条引用？"
        }
        description={
          unlinkTarget && (unlinkTarget.refCount ?? 1) > 1
            ? `该操作仅从「${unlinkTarget.poolDisplayName ?? unlinkTarget.pool}」池移除此图片引用；底层原图仍被其他 ${(unlinkTarget.refCount ?? 1) - 1} 个资产池引用，R2 原图与直链将完整保留。`
            : me.gcEnabled
              ? "此操作不可逆：移除该池的最后一条引用后，图床服务端后台 GC 将在宽限期后自动清理 R2 原图与 CDN 缓存，所有引用该直链的外部页面将失效。"
              : "此操作不可逆：将移除该原图的最后一条引用（当前后台 GC 已关闭，开启后将自动回收 R2 原图）。"
        }
        detail={
          unlinkTarget
            ? `${unlinkTarget.displayName} (池：${unlinkTarget.pool ?? activePool ?? "default"} · v${unlinkTarget.version} · ${unlinkTarget.objectKey})`
            : undefined
        }
        confirmLabel="确认移除引用"
        tone="danger"
        busy={unlinking}
        onConfirm={handleConfirmUnlink}
        onOpenChange={(open) => {
          if (!open) setUnlinkTarget(null)
        }}
      />

      {/* Batch Unlink / Empty Pool Trash Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(batchUnlinkConfirm)}
        title={
          batchUnlinkConfirm?.mode === "empty-pool"
            ? `确认清空「${batchUnlinkConfirm.poolDisplayName}」回收站？`
            : `确认批量移除 ${batchUnlinkConfirm?.items.length ?? 0} 条池引用？`
        }
        description={
          batchUnlinkConfirm?.mode === "empty-pool"
            ? `将移除「${batchUnlinkConfirm.poolDisplayName}」池回收站中的全部 ${batchUnlinkConfirm.totalCount} 条引用（不会影响其他资产池正在引用的图片）。所有池引用归零的原图将进入后台 GC 宽限队列并清理 R2 原图与 CDN 缓存。`
            : batchUnlinkConfirm
              ? `本次将移除 ${batchUnlinkConfirm.items.length} 条池引用（涉及 ${batchUnlinkConfirm.uniqueObjectCount} 张物理原图）：其中 ${batchUnlinkConfirm.sharedObjectCount} 张仍有其他资产池引用（R2 原图保留），${batchUnlinkConfirm.zeroRefObjectCount} 张将归零引用并在宽限期后由后台 GC 自动清理 R2 原图与 CDN 缓存。`
              : ""
        }
        confirmLabel={
          batchUnlinkConfirm?.mode === "empty-pool"
            ? "确认清空回收站"
            : "确认批量移除"
        }
        tone="danger"
        busy={batchUnlinking}
        onConfirm={handleConfirmBatchUnlink}
        onOpenChange={(open) => {
          if (!open && !batchUnlinking) setBatchUnlinkConfirm(null)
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
