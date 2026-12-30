import * as React from "react"
import Link from "@/lib/navigation"
import {
  ExternalLink,
  History,
  ImagePlus,
  LoaderCircle,
  RotateCcw,
  Save,
  Send,
  Trash2,
} from "lucide-react"
import { AdminDatePicker } from "@/components/admin/admin-date-picker"
import {
  DeferredRichEditor,
  DeferredMdxEditor,
} from "@/components/admin/deferred-article-editor"
import { MediaPicker } from "@/components/admin/media/media-picker"
import { Button } from "@/components/ui/button"
import {
  EnhancedActionForm,
  EnhancedSubmitButton,
} from "@/components/form/enhanced-action-form"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { uploadMediaFile } from "@/components/admin/media/media-api"
import { updateArticleAction } from "@/lib/action-links"
import {
  areArticleDraftsEqual,
  clearLocalArticleDraft,
  formatAutosaveTime,
  getEditorDraftStorageKey,
  readLocalArticleDraft,
  writeLocalArticleDraft,
  type StoredArticleDraft,
} from "@/lib/article-editor-autosave"
import { canUseVisualEditor } from "@/lib/mdx-editor/visual-support"
import { hasMissingImageAlt } from "@/lib/media/references"
import { FORM_ERROR_MESSAGES } from "@/lib/form-error-messages"
import { cn } from "@/lib/utils"

type AdminArticleEditorFormProps = {
  mode: "create" | "edit"
  action: string
  defaultIntent?: "draft" | "publish"
  values: {
    slug: string
    title: string
    desc: string
    category: string
    tags: string
    cover: string
    publishedAt: string
    content: string
    seriesId?: string
    seriesOrder?: string
  }
  seriesOptions?: Array<{
    id: string
    slug: string
    title: string
  }>
  statusLabel: string
  lastEditedByName?: string | null
  historyHref?: string
  previewHref?: string | null
  message?: string | null
}

function AdminArticleEditorForm({
  mode,
  action,
  defaultIntent = "draft",
  values,
  seriesOptions = [],
  statusLabel,
  lastEditedByName,
  historyHref,
  previewHref,
  message,
}: AdminArticleEditorFormProps) {
  const [activeMode, setActiveMode] = React.useState<"create" | "edit">(mode)
  const [activeAction, setActiveAction] = React.useState(action)
  const [activeSlug, setActiveSlug] = React.useState(values.slug)
  const [activeStatusLabel, setActiveStatusLabel] = React.useState(statusLabel)
  const [baselineValues, setBaselineValues] = React.useState(values)
  const [activeDefaultIntent, setActiveDefaultIntent] = React.useState<
    "draft" | "publish"
  >(defaultIntent)
  const [draft, setDraft] = React.useState(values)
  const [isCoverUploading, setIsCoverUploading] = React.useState(false)
  const [coverUploadError, setCoverUploadError] = React.useState<string | null>(
    null
  )
  const [activeEditorView, setActiveEditorView] = React.useState<
    "visual" | "source"
  >(() => (canUseVisualEditor(values.content) ? "visual" : "source"))
  const [recoveredDraft, setRecoveredDraft] =
    React.useState<StoredArticleDraft | null>(null)
  const [autosavedAt, setAutosavedAt] = React.useState<string | null>(null)
  const [inFlightEditNotice, setInFlightEditNotice] = React.useState<
    string | null
  >(null)
  const formRef = React.useRef<HTMLFormElement | null>(null)
  const draftSubmitRef = React.useRef<HTMLButtonElement | null>(null)
  const publishSubmitRef = React.useRef<HTMLButtonElement | null>(null)
  const submittedRef = React.useRef(false)
  const hasEditedRef = React.useRef(false)
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const recoveredDraftRef = React.useRef(recoveredDraft)
  recoveredDraftRef.current = recoveredDraft
  const submittedSnapshotRef = React.useRef<typeof values | null>(null)
  const submittedIntentRef = React.useRef<"draft" | "publish">(defaultIntent)
  const preservePropDraftRef = React.useRef(false)

  const propStorageKey = React.useMemo(
    () => getEditorDraftStorageKey(mode, values.slug),
    [mode, values.slug]
  )
  const storageKey = React.useMemo(
    () => getEditorDraftStorageKey(activeMode, activeSlug),
    [activeMode, activeSlug]
  )
  const isDirty = React.useMemo(
    () => !areArticleDraftsEqual(draft, baselineValues),
    [draft, baselineValues]
  )
  const visualEditorAvailable = canUseVisualEditor(draft.content)

  const initialValuesRef = React.useRef(values)
  initialValuesRef.current = values

  // Detect recoverable local draft once per mounted article route
  React.useEffect(() => {
    hasEditedRef.current = false
    setBaselineValues(initialValuesRef.current)
    const stored = readLocalArticleDraft(
      propStorageKey,
      initialValuesRef.current
    )
    setRecoveredDraft(stored)
  }, [propStorageKey])

  // Debounced localStorage autosave whenever draft differs from server values.
  // While an unresolved recovery banner is shown, pause autosave so typing into
  // another field does not silently overwrite the pending local draft.
  React.useEffect(() => {
    if (submittedRef.current || recoveredDraft) return
    if (!isDirty) {
      if (hasEditedRef.current) {
        clearLocalArticleDraft(storageKey)
      }
      setAutosavedAt(null)
      return
    }
    hasEditedRef.current = true
    const timer = window.setTimeout(() => {
      if (submittedRef.current) return
      const stored = writeLocalArticleDraft(storageKey, draft, baselineValues)
      if (stored) {
        setAutosavedAt(stored.savedAt)
      }
    }, 800)
    return () => window.clearTimeout(timer)
  }, [baselineValues, draft, isDirty, recoveredDraft, storageKey])

  // Warn before unloading tab/window when there are unsaved changes
  React.useEffect(() => {
    if (!isDirty) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (submittedRef.current) return
      event.preventDefault()
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [isDirty])

  // Ctrl/Cmd + S shortcut triggers the article's default save intent
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.key.toLowerCase() !== "s"
      ) {
        return
      }
      event.preventDefault()
      const form = formRef.current
      if (!form) return
      const submitter =
        activeDefaultIntent === "publish"
          ? publishSubmitRef.current
          : draftSubmitRef.current
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit(submitter ?? undefined)
      } else {
        submitter?.click()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [activeDefaultIntent])

  function handleBeforeSubmit(formData: FormData) {
    submittedSnapshotRef.current = { ...draftRef.current }
    submittedIntentRef.current =
      String(formData.get("intent") ?? "").trim() === "publish"
        ? "publish"
        : "draft"
    setInFlightEditNotice(null)
  }

  function handleFormCommitted(result: { redirectTo?: string }): boolean | void {
    const submittedSnapshot = submittedSnapshotRef.current
    const latestDraft = draftRef.current
    const hasPendingRecovery = recoveredDraftRef.current !== null
    const changedDuringFlight =
      submittedSnapshot !== null &&
      !areArticleDraftsEqual(latestDraft, submittedSnapshot)

    if (changedDuringFlight && submittedSnapshot) {
      let createdSlug: string | null = null
      if (activeMode === "create" && result.redirectTo) {
        const match = /^\/admin\/articles\/([^/?#]+)\/edit(?:[?#]|$)/.exec(
          result.redirectTo
        )
        if (match) {
          try {
            createdSlug = decodeURIComponent(match[1])
          } catch {
            createdSlug = match[1]
          }
        }
      }

      if (activeMode === "create" && createdSlug && !hasPendingRecovery) {
        const targetKey = getEditorDraftStorageKey("edit", createdSlug)
        const migrated = writeLocalArticleDraft(
          targetKey,
          { ...latestDraft, slug: createdSlug },
          { ...submittedSnapshot, slug: createdSlug }
        )
        if (migrated) {
          clearLocalArticleDraft(storageKey)
          submittedRef.current = true
          return
        }
      }

      // Advance server baseline, status badge, and default save intent to match
      // the committed request, preserve post-submit edits (without clobbering
      // an unresolved recovery draft), and stay on the page instead of losing
      // keystrokes. If a create request already created the article on the
      // server, transition the form to edit mode so the next save updates it
      // instead of failing with ARTICLE_SLUG_TAKEN.
      const nextBaseline = createdSlug
        ? { ...submittedSnapshot, slug: createdSlug }
        : submittedSnapshot
      const nextLatest = createdSlug
        ? { ...latestDraft, slug: createdSlug }
        : latestDraft
      const nextStorageKey = createdSlug
        ? getEditorDraftStorageKey("edit", createdSlug)
        : storageKey

      if (createdSlug) {
        if (hasPendingRecovery) {
          preservePropDraftRef.current = true
          setRecoveredDraft(null)
        }
        setActiveMode("edit")
        setActiveAction(updateArticleAction)
        setActiveSlug(createdSlug)
        setDraft((current) => ({ ...current, slug: createdSlug }))
      }
      setBaselineValues(nextBaseline)
      setActiveDefaultIntent(submittedIntentRef.current)
      setActiveStatusLabel(
        submittedIntentRef.current === "publish" ? "已发布" : "草稿"
      )
      if (!hasPendingRecovery || createdSlug) {
        const stored = writeLocalArticleDraft(
          nextStorageKey,
          nextLatest,
          nextBaseline
        )
        if (stored) {
          setAutosavedAt(stored.savedAt)
        }
      }
      setInFlightEditNotice(
        createdSlug
          ? "文章已创建并切换为编辑模式，你在保存期间继续修改的内容已保留，请再次点击保存。"
          : "上一版内容已保存，你在保存期间继续修改的内容已保留，请再次点击保存。"
      )
      return false
    }

    submittedRef.current = true
    if (!hasPendingRecovery) {
      clearLocalArticleDraft(storageKey)
      if (propStorageKey !== storageKey && !preservePropDraftRef.current) {
        clearLocalArticleDraft(propStorageKey)
      }
      setAutosavedAt(null)
    }
  }

  function handleNativeSubmit() {
    submittedRef.current = true
  }

  function handleFieldChange(field: keyof typeof values) {
    return (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>
    ) => {
      const nextValue = event.target.value

      setDraft((current) => ({
        ...current,
        [field]: nextValue,
      }))
    }
  }

  async function handleCoverUpload(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ""

    if (!file) {
      return
    }

    setCoverUploadError(null)
    setIsCoverUploading(true)

    try {
      const asset = await uploadMediaFile(file)
      setDraft((current) => ({
        ...current,
        cover: asset.publicUrl,
      }))
    } catch (error) {
      setCoverUploadError(
        error instanceof Error ? error.message : "封面上传失败"
      )
    } finally {
      setIsCoverUploading(false)
    }
  }

  function validateArticleForm(formData: FormData) {
    const content = String(formData.get("content") ?? "")
    return hasMissingImageAlt(content)
      ? FORM_ERROR_MESSAGES.ARTICLE_IMAGE_ALT_REQUIRED
      : null
  }

  const showingSourceEditor =
    activeEditorView === "source" ||
    (activeEditorView === "visual" && !visualEditorAvailable)
  const showingVisualEditor =
    activeEditorView === "visual" && visualEditorAvailable

  return (
    <section className="admin-surface p-4 sm:p-6 lg:p-7">
      <div className="flex flex-col gap-3 border-b border-white/10 pb-5">
        <div className="flex flex-wrap items-center gap-3">
          <p className="admin-kicker-accent">
            {activeMode === "create" ? "New Article" : "Edit Article"}
          </p>
          <span className="admin-status-pill admin-status-muted">
            {activeStatusLabel}
          </span>
        </div>
        <div className="flex flex-col gap-2 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <h1 className="admin-title">
              {activeMode === "create" ? "新建文章" : "在线编辑文章"}
            </h1>
          </div>

          <div className="flex flex-wrap gap-3 text-sm text-[#9aa79a]">
            {lastEditedByName ? (
              <span>最近编辑：{lastEditedByName}</span>
            ) : null}
            {historyHref ? (
              <Link
                href={historyHref}
                className="admin-link inline-flex items-center gap-1.5"
              >
                <History className="size-3.5" aria-hidden="true" />
                查看修订历史
              </Link>
            ) : null}
            {previewHref && activeDefaultIntent === "publish" ? (
              <Link
                href={previewHref}
                className="admin-link inline-flex items-center gap-1.5"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
                预览公开页
              </Link>
            ) : null}
          </div>
        </div>
        {message ? <p className="admin-copy">{message}</p> : null}
        {recoveredDraft ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 border border-[var(--safety-exit-green)]/35 bg-[var(--safety-exit-green)]/10 px-4 py-3 text-sm text-[#edf3e9]"
          >
            <div className="min-w-0">
              <p className="font-medium">
                发现未提交的本地暂存草稿（{formatAutosaveTime(recoveredDraft.savedAt)}）
              </p>
              <p className="mt-0.5 text-xs text-[#9aa79a]">
                可一键恢复上次未保存的编辑内容，或丢弃以保留服务端当前版本。
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  clearLocalArticleDraft(storageKey)
                  setRecoveredDraft(null)
                }}
              >
                丢弃
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  const restored =
                    activeMode === "edit"
                      ? { ...recoveredDraft.values, slug: activeSlug }
                      : recoveredDraft.values
                  setDraft(restored)
                  if (!canUseVisualEditor(restored.content)) {
                    setActiveEditorView("source")
                  }
                  setAutosavedAt(recoveredDraft.savedAt)
                  setRecoveredDraft(null)
                }}
              >
                <RotateCcw className="size-3.5" aria-hidden="true" />
                恢复本地草稿
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <EnhancedActionForm
        formRef={formRef}
        action={activeAction}
        validate={validateArticleForm}
        onBeforeSubmit={handleBeforeSubmit}
        onSuccess={handleFormCommitted}
        onNativeSubmit={handleNativeSubmit}
        errorClassName="mt-4 border-t border-[var(--admin-danger)]/20 pt-4 text-sm text-[var(--admin-danger)]"
      >
        {inFlightEditNotice ? (
          <div
            role="status"
            className="mt-4 border border-[var(--safety-exit-green)]/35 bg-[var(--safety-exit-green)]/10 px-4 py-3 text-sm text-[#edf3e9]"
          >
            {inFlightEditNotice}
          </div>
        ) : null}
        <section
          data-editor-section="metadata"
          className="border-b border-white/10 py-6"
        >
          <div className="border-b border-white/10 pb-4">
            <p className="admin-kicker">Article Metadata</p>
            <h2 className="mt-2 text-xl font-semibold tracking-tight text-[#edf3e9]">
              文章元数据
            </h2>
          </div>

          <div className="mt-5 grid gap-5">
            {activeMode === "edit" ? (
              <input type="hidden" name="slug" value={draft.slug} />
            ) : null}

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="article-title" className="text-[#dce6d8]">
                  标题
                </Label>
                <Input
                  id="article-title"
                  type="text"
                  name="title"
                  required
                  value={draft.title}
                  onChange={handleFieldChange("title")}
                  className="admin-input"
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="article-slug" className="text-[#dce6d8]">
                  Slug
                </Label>
                <Input
                  id="article-slug"
                  type="text"
                  name="slug"
                  required
                  readOnly={activeMode === "edit"}
                  value={draft.slug}
                  onChange={handleFieldChange("slug")}
                  className="admin-input read-only:bg-[#10130f] read-only:text-[#748073]"
                />
              </div>
            </div>

            <div className="grid gap-2">
              <Label htmlFor="article-desc" className="text-[#dce6d8]">
                摘要
              </Label>
              <Textarea
                id="article-desc"
                name="desc"
                required
                value={draft.desc}
                onChange={handleFieldChange("desc")}
                rows={3}
                className="admin-input leading-7"
              />
            </div>

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="article-category" className="text-[#dce6d8]">
                  分类
                </Label>
                <Input
                  id="article-category"
                  type="text"
                  name="category"
                  required
                  value={draft.category}
                  onChange={handleFieldChange("category")}
                  className="admin-input"
                />
              </div>

              <div className="grid gap-2">
                <Label
                  htmlFor="article-published-at"
                  className="text-[#dce6d8]"
                >
                  发布日期
                </Label>
                <AdminDatePicker
                  id="article-published-at"
                  name="publishedAt"
                  required
                  value={draft.publishedAt}
                  onChange={(publishedAt) =>
                    setDraft((current) => ({ ...current, publishedAt }))
                  }
                />
              </div>
            </div>

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="article-series" className="text-[#dce6d8]">
                  所属专题（可选）
                </Label>
                <select
                  id="article-series"
                  name="seriesId"
                  value={draft.seriesId ?? ""}
                  onChange={(event) => {
                    const nextSeriesId = event.target.value
                    setDraft((current) => ({
                      ...current,
                      seriesId: nextSeriesId,
                      seriesOrder: nextSeriesId ? (current.seriesOrder ?? "") : "",
                    }))
                  }}
                  className="admin-input h-10 w-full rounded-md border border-white/15 bg-[#10130f] px-3 text-sm text-[#edf3e9]"
                >
                  <option value="">不归属任何专题</option>
                  {seriesOptions.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title} ({item.slug})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="article-series-order" className="text-[#dce6d8]">
                  专题阅读顺序（可选，正整数）
                </Label>
                <Input
                  id="article-series-order"
                  type="number"
                  name="seriesOrder"
                  min={1}
                  max={9999}
                  disabled={!draft.seriesId}
                  value={draft.seriesOrder ?? ""}
                  onChange={handleFieldChange("seriesOrder")}
                  placeholder={
                    draft.seriesId ? "例如：1、2、3（留空按发布时间排序）" : "先选择所属专题"
                  }
                  className="admin-input disabled:opacity-50"
                />
              </div>
            </div>

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="grid gap-2">
                <Label htmlFor="article-tags" className="text-[#dce6d8]">
                  标签
                </Label>
                <Input
                  id="article-tags"
                  type="text"
                  name="tags"
                  required
                  value={draft.tags}
                  onChange={handleFieldChange("tags")}
                  placeholder="用逗号分隔，例如：writing, systems"
                  className="admin-input"
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="article-cover" className="text-[#dce6d8]">
                  封面（可选）
                </Label>
                <div className="flex flex-col gap-2">
                  <Input
                    id="article-cover"
                    type="text"
                    name="cover"
                    value={draft.cover}
                    onChange={handleFieldChange("cover")}
                    placeholder="留空则不显示封面"
                    className="admin-input"
                  />
                  <div className="flex flex-wrap gap-2">
                    <MediaPicker
                      onSelect={(asset) => {
                        setDraft((current) => ({
                          ...current,
                          cover: asset.publicUrl,
                        }))
                        setCoverUploadError(null)
                      }}
                      buttonLabel="选择媒体"
                    />
                    <input
                      id="article-cover-upload"
                      className="sr-only"
                      type="file"
                      accept="image/jpeg,image/png,image/webp,image/gif"
                      onChange={handleCoverUpload}
                      aria-label="上传封面"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isCoverUploading}
                      onClick={() =>
                        document.getElementById("article-cover-upload")?.click()
                      }
                    >
                      {isCoverUploading ? (
                        <LoaderCircle
                          className="size-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <ImagePlus className="size-3.5" aria-hidden="true" />
                      )}
                      {isCoverUploading ? "上传中…" : "上传封面"}
                    </Button>
                    {draft.cover ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setDraft((current) => ({ ...current, cover: "" }))
                          setCoverUploadError(null)
                        }}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        清空封面
                      </Button>
                    ) : null}
                  </div>
                </div>
                {coverUploadError ? (
                  <p className="text-xs text-[var(--admin-danger)]">
                    {coverUploadError}
                  </p>
                ) : null}
                {draft.cover ? (
                  <div className="mt-1 overflow-hidden border border-white/10 bg-[#10130f]">
                    <img
                      src={draft.cover}
                      alt="当前文章封面"
                      className="h-28 w-full object-cover"
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <input type="hidden" name="content" value={draft.content} />
        </section>

        <section data-editor-workbench className="mt-6">
          <div
            aria-label="编辑视图"
            className="mb-4 grid grid-cols-2 border border-white/10 bg-white/[0.03] p-1"
          >
            <button
              type="button"
              aria-pressed={activeEditorView === "visual"}
              aria-controls="article-editor-visual-panel"
              disabled={!visualEditorAvailable}
              title={
                visualEditorAvailable
                  ? "使用可视化编辑器"
                  : "当前正文包含复杂 MDX，请使用源码模式"
              }
              className={cn(
                "min-h-10 px-3 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                activeEditorView === "visual"
                  ? "bg-[var(--safety-exit-green)]/15 text-[var(--safety-exit-green-strong)]"
                  : "text-[#9aa79a] hover:bg-white/[0.05] hover:text-[#edf3e9]"
              )}
              onClick={() => setActiveEditorView("visual")}
            >
              可视化
            </button>
            <button
              type="button"
              aria-pressed={activeEditorView === "source"}
              aria-controls="article-editor-source-panel"
              className={cn(
                "min-h-10 px-3 text-sm font-semibold transition-colors",
                activeEditorView === "source"
                  ? "bg-[var(--safety-exit-green)]/15 text-[var(--safety-exit-green-strong)]"
                  : "text-[#9aa79a] hover:bg-white/[0.05] hover:text-[#edf3e9]"
              )}
              onClick={() => setActiveEditorView("source")}
            >
              源码
            </button>
          </div>

          <div className="grid min-w-0 gap-6">
            {showingSourceEditor ? (
              <section
                id="article-editor-source-panel"
                data-editor-panel="source"
                data-testid="article-editor-source-panel"
                aria-labelledby="article-editor-source-heading"
                className="min-w-0 overflow-hidden border border-white/10 bg-[#10130f]"
              >
                <div
                  data-editor-panel-header
                  className="flex min-h-16 items-center justify-between gap-3 border-b border-white/10 bg-white/[0.02] px-4 py-3 sm:px-5"
                >
                  <div className="min-w-0">
                    <p className="admin-kicker-accent">MDX Source</p>
                    <h2
                      id="article-editor-source-heading"
                      className="mt-1 text-lg font-semibold tracking-tight text-[#edf3e9]"
                    >
                      MDX 源码
                    </h2>
                  </div>
                  <p className="shrink-0 text-xs text-[#748073]">
                    {visualEditorAvailable ? "可编辑" : "复杂 MDX / 源码"}
                  </p>
                </div>
                <div className="h-[32rem] min-h-0 overflow-hidden">
                  <DeferredMdxEditor
                    id="article-content"
                    ariaLabel="MDX 源码编辑器"
                    value={draft.content}
                    className="h-full rounded-none border-0"
                    onChange={(content) => {
                      setDraft((current) => ({
                        ...current,
                        content,
                      }))
                    }}
                  />
                </div>
              </section>
            ) : null}

            {showingVisualEditor ? (
              <section
                id="article-editor-visual-panel"
                data-editor-panel="visual"
                data-testid="article-editor-visual-panel"
                aria-labelledby="article-editor-visual-heading"
                className="min-w-0 overflow-hidden border border-white/10 bg-[#10130f]"
              >
                <div
                  data-editor-panel-header
                  className="flex min-h-16 items-center justify-between gap-3 border-b border-white/10 bg-white/[0.02] px-4 py-3 sm:px-5"
                >
                  <div className="min-w-0">
                    <p className="admin-kicker-accent">Structured Editor</p>
                    <h2
                      id="article-editor-visual-heading"
                      className="mt-1 text-lg font-semibold tracking-tight text-[#edf3e9]"
                    >
                      可视化编辑器
                    </h2>
                  </div>
                  <p className="shrink-0 text-xs text-[#748073]">
                    正文保存为 MDX
                  </p>
                </div>
                <DeferredRichEditor
                  value={draft.content}
                  ariaLabel="文章可视化编辑器"
                  onChange={(content) => {
                    setDraft((current) => ({
                      ...current,
                      content,
                    }))
                  }}
                />
              </section>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-5">
              <p className="text-xs text-[#748073]">
                {autosavedAt
                  ? `已自动暂存到本地（${formatAutosaveTime(autosavedAt)}）· 按 Ctrl/⌘+S 快速保存`
                  : isDirty
                    ? "有未保存更改 · 即将自动暂存到本地（Ctrl/⌘+S 快速保存）"
                    : "按 Ctrl/⌘+S 快速保存"}
              </p>
              <div className="flex flex-wrap gap-3">
                <EnhancedSubmitButton
                  ref={draftSubmitRef}
                  type="submit"
                  name="intent"
                  value="draft"
                  variant="outline"
                  pendingLabel="保存中..."
                >
                  <Save className="size-4" aria-hidden="true" />
                  保存草稿
                </EnhancedSubmitButton>
                <EnhancedSubmitButton
                  ref={publishSubmitRef}
                  type="submit"
                  name="intent"
                  value="publish"
                  pendingLabel="发布中..."
                >
                  <Send className="size-4" aria-hidden="true" />
                  发布更新
                </EnhancedSubmitButton>
              </div>
            </div>
          </div>
        </section>
      </EnhancedActionForm>
    </section>
  )
}

export { AdminArticleEditorForm }
