import { WorkflowPanel } from "./workflow-state"
import { Discussions } from "./discussions"
import { SchedulePanel } from "./schedule"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from "react-router"
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  LoaderCircle,
  Lock,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  ShieldAlert,
  Undo2,
} from "lucide-react"
import type { Identity } from "./api"
import { Heading } from "./components"
import {
  findPartIdsAlongPointer,
  type FocusTarget,
  type PathSegment,
} from "./composer-state"
import { ComposerProvider } from "./composition-editor"
import { EditLock, useEditLease } from "./edit-lease"
import {
  EntriesError,
  entryDisplayTitle,
  entryStatus,
  suggestSlug,
  type EntriesClient,
  type EntryDetail,
  type EntrySummary,
} from "./entries-api"
import { SchemaFieldsRenderer, type FieldErrorMap } from "./entry-form-fields"
import {
  buildComparableSnapshot,
  buildFieldTargetIndex,
  buildInitialDraftForCreate,
  buildInitialDraftFromEntry,
  deepCloneJson,
  findUnknownKeys,
  getRecordFields,
  hasOwn,
  humanizeValidationMessage,
  isPlainObject,
  isSnapshotDirty,
  isSupportedFieldKind,
  latestSchemasByType,
  matchPointerTarget,
  pointerToDomId,
  serializeContentForSubmit,
  updateValueAtKeys,
  type DraftContentState,
  type FormSnapshot,
} from "./form-state"
import type { Policy, Powers } from "./policy"
import { Preview } from "./preview"
import { Publication } from "./publication"
import {
  SchemasError,
  type PermittedField,
  type PermittedSchema,
  type SchemasClient,
} from "./schemas-api"
import "./entry-form.css"
import "./composer.css"

const MAX_UNDO_HISTORY = 100
const COALESCE_WINDOW_MS = 900

interface SummaryErrorItem {
  pointer: string
  domId: string | null
  label: string
  message: string
  code: string
}

interface ConflictState {
  staleVersion: number
  copyJson: string
  copied: boolean
  showCopyPanel: boolean
  resolving: boolean
}

interface EditableDocState {
  title: string
  slug: string
  draft: DraftContentState
}

interface UndoEntry {
  before: EditableDocState
  after: EditableDocState
  focusOnUndo: FocusTarget | null
  focusOnRedo: FocusTarget | null
  coalesceKey?: string
  timestamp: number
}

interface HistoryState {
  past: UndoEntry[]
  future: UndoEntry[]
}

function cloneDocState(doc: EditableDocState): EditableDocState {
  return {
    title: doc.title,
    slug: doc.slug,
    draft: {
      values: deepCloneJson(doc.draft.values),
      rawIntegers: { ...doc.draft.rawIntegers },
    },
  }
}

function applyFocusTarget(target: FocusTarget) {
  if (target.kind === "part") {
    const partEl = document.querySelector<HTMLElement>(
      `[data-composer-part][data-part-id="${CSS.escape(target.partId)}"]`,
    )
    if (!partEl) return
    const tryControl = (ctrl: string): boolean => {
      const btn = partEl.querySelector<HTMLElement>(`[data-part-control="${ctrl}"]`)
      if (btn && !(btn as HTMLButtonElement).disabled) {
        btn.focus()
        return true
      }
      return false
    }
    if (target.control && tryControl(target.control)) return
    if (target.control === "move-up" && tryControl("move-down")) return
    if (target.control === "move-down" && tryControl("move-up")) return
    if (tryControl("header")) return
    partEl.focus()
    return
  }

  if (target.kind === "container-add") {
    const addBtn = document.querySelector<HTMLElement>(
      `[data-composer-add="${CSS.escape(target.containerPointer)}"]`,
    )
    if (addBtn && !(addBtn as HTMLButtonElement).disabled) {
      addBtn.focus()
      return
    }
    const containerEl = document.getElementById(pointerToDomId(target.containerPointer))
    containerEl?.focus()
    return
  }

  const el = document.getElementById(target.domId)
  if (el && !(el as HTMLInputElement).disabled) {
    el.focus()
  }
}

function mergeServerReadOnlyFields(
  fields: PermittedField[],
  userValues: Record<string, unknown>,
  serverValues: Record<string, unknown>,
): Record<string, unknown> {
  const next = deepCloneJson(userValues)
  for (const field of fields) {
    if (!field.editable || !isSupportedFieldKind(field.kind)) {
      if (hasOwn(serverValues, field.key)) {
        next[field.key] = deepCloneJson(serverValues[field.key])
      } else {
        delete next[field.key]
      }
      continue
    }
    if (field.kind === "record") {
      const userSub = isPlainObject(next[field.key]) ? (next[field.key] as Record<string, unknown>) : undefined
      const serverSub = isPlainObject(serverValues[field.key]) ? (serverValues[field.key] as Record<string, unknown>) : undefined
      if (userSub && serverSub) {
        next[field.key] = mergeServerReadOnlyFields(getRecordFields(field), userSub, serverSub)
      }
    }
  }
  return next
}

function UnsavedChangesDialog({
  onStay,
  onLeave,
}: {
  onStay: () => void
  onLeave: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stayRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current!
    if (!dialog.open) dialog.showModal()
    stayRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  return <dialog
    ref={dialogRef}
    className="entries-dialog"
    aria-labelledby="unsaved-guard-title"
    aria-describedby="unsaved-guard-desc"
    onCancel={event => {
      event.preventDefault()
      onStay()
    }}
  >
    <h2 id="unsaved-guard-title">Unsaved changes</h2>
    <p id="unsaved-guard-desc">
      You have unsaved changes in this form. Leave this page and discard your changes?
    </p>
    <div className="entries-dialog-actions">
      <button ref={stayRef} type="button" className="entries-secondary-btn" onClick={onStay}>
        Stay on page
      </button>
      <button type="button" className="action" onClick={onLeave}>
        Leave without saving
      </button>
    </div>
  </dialog>
}

export function EntryFormPage({
  mode,
  user,
  entries,
  schemas,
  policy,
}: {
  mode: "create" | "edit"
  user: Identity
  entries: EntriesClient
  schemas: SchemasClient
  policy: Policy
}) {
  const { id: routeEntryId } = useParams<{ id?: string }>()
  const [searchParams] = useSearchParams()
  const parentParam = searchParams.get("parent") || null
  const navigate = useNavigate()
  const location = useLocation()

  const flashNotice = (location.state as { flashNotice?: string } | null)?.flashNotice ?? ""

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<{ status: number, message: string } | null>(null)
  const [permissionBlocked, setPermissionBlocked] = useState("")

  // Create mode state
  const [availableSchemas, setAvailableSchemas] = useState<PermittedSchema[]>([])
  const [reusableTypeKeys, setReusableTypeKeys] = useState<ReadonlySet<string>>(new Set())
  const [parentDetail, setParentDetail] = useState<EntryDetail | null>(null)
  const [resolvedParentId, setResolvedParentId] = useState<string | null>(null)
  const [selectedTypeKey, setSelectedTypeKey] = useState<string>("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [contentTitleTouched, setContentTitleTouched] = useState(false)

  // Shared / Edit mode state
  const [entryDetail, setEntryDetail] = useState<EntryDetail | null>(null)
  const [activeSchema, setActiveSchema] = useState<PermittedSchema | null>(null)
  const [caps, setCaps] = useState<Powers | null>(null)

  const [doc, setDoc] = useState<EditableDocState>({
    title: "",
    slug: "",
    draft: { values: {}, rawIntegers: {} },
  })
  const docRef = useRef(doc)
  docRef.current = doc

  const [history, setHistory] = useState<HistoryState>({ past: [], future: [] })
  const [collapsedParts, setCollapsedParts] = useState<ReadonlySet<string>>(new Set())
  const [focusRequest, setFocusRequest] = useState<{ target: FocusTarget, seq: number } | null>(null)

  const [baseline, setBaseline] = useState<FormSnapshot | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [notice, setNotice] = useState(flashNotice)
  const [fieldErrors, setFieldErrors] = useState<FieldErrorMap>({})
  const [summaryErrors, setSummaryErrors] = useState<SummaryErrorItem[]>([])
  const [permissionErrorOnSubmit, setPermissionErrorOnSubmit] = useState(false)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const errorSummaryRef = useRef<HTMLDivElement>(null)
  const conflictRef = useRef<HTMLDivElement>(null)
  const entryCacheRef = useRef<Map<string, EntrySummary | null>>(new Map())

  const { title, slug, draft } = doc

  // Clear Space-scoped entry summary cache whenever the session/space changes.
  useEffect(() => {
    entryCacheRef.current.clear()
  }, [user.space_id, entries])

  useEffect(() => {
    if (flashNotice) setNotice(flashNotice)
  }, [flashNotice])

  // Apply queued focus restoration after React renders the updated DOM.
  useEffect(() => {
    if (!focusRequest) return
    const frame = requestAnimationFrame(() => {
      applyFocusTarget(focusRequest.target)
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequest])

  const scheduleFocus = useCallback((target: FocusTarget | null) => {
    if (!target) return
    setFocusRequest(prev => ({ target, seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  const resetHistory = useCallback(() => {
    setHistory({ past: [], future: [] })
  }, [])

  const commitDocChange = useCallback((
    nextDoc: EditableDocState,
    options: {
      structural: boolean
      coalesceKey?: string
      focusAfter?: FocusTarget | null
      focusOnUndo?: FocusTarget | null
    },
  ) => {
    const before = cloneDocState(docRef.current)
    const after = cloneDocState(nextDoc)
    const now = Date.now()

    setDoc(after)
    setHistory(prev => {
      const nextPast = [...prev.past]
      const top = nextPast[nextPast.length - 1]
      if (
        !options.structural &&
        options.coalesceKey &&
        top &&
        top.coalesceKey === options.coalesceKey &&
        now - top.timestamp <= COALESCE_WINDOW_MS
      ) {
        nextPast[nextPast.length - 1] = {
          ...top,
          after,
          timestamp: now,
        }
      } else {
        nextPast.push({
          before,
          after,
          focusOnUndo: options.focusOnUndo ?? null,
          focusOnRedo: options.focusAfter ?? null,
          coalesceKey: options.structural ? undefined : options.coalesceKey,
          timestamp: now,
        })
        if (nextPast.length > MAX_UNDO_HISTORY) {
          nextPast.shift()
        }
      }
      return { past: nextPast, future: [] }
    })

    if (options.focusAfter) {
      scheduleFocus(options.focusAfter)
    }
  }, [scheduleFocus])

  const handleUndo = useCallback(() => {
    setHistory(prev => {
      if (prev.past.length === 0) return prev
      const nextPast = prev.past.slice(0, -1)
      const record = prev.past[prev.past.length - 1]!
      const restored = cloneDocState(record.before)
      setDoc(restored)
      scheduleFocus(record.focusOnUndo)
      return {
        past: nextPast,
        future: [record, ...prev.future].slice(0, MAX_UNDO_HISTORY),
      }
    })
  }, [scheduleFocus])

  const handleRedo = useCallback(() => {
    setHistory(prev => {
      if (prev.future.length === 0) return prev
      const [record, ...restFuture] = prev.future
      const restored = cloneDocState(record!.after)
      setDoc(restored)
      scheduleFocus(record!.focusOnRedo)
      return {
        past: [...prev.past, record!].slice(-MAX_UNDO_HISTORY),
        future: restFuture,
      }
    })
  }, [scheduleFocus])

  const handleToggleCollapse = useCallback((partId: string) => {
    setCollapsedParts(prev => {
      const next = new Set(prev)
      if (next.has(partId)) next.delete(partId)
      else next.add(partId)
      return next
    })
  }, [])

  // Load initial data for Create or Edit mode.
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    setPermissionBlocked("")
    setFieldErrors({})
    setSummaryErrors([])
    setPermissionErrorOnSubmit(false)
    setConflict(null)
    setCollapsedParts(new Set())
    resetHistory()

    async function loadCreate() {
      const [schemaList, parentInfo] = await Promise.all([
        schemas.listSchemas({}, controller.signal),
        parentParam
          ? entries.getEntry(parentParam, controller.signal)
          : entries.listChildren({ limit: 1, offset: 0 }, controller.signal).then(page => ({ rootId: page.parent_id })),
      ])
      if (controller.signal.aborted) return

      setReusableTypeKeys(new Set(schemaList.schemas.filter(s => s.reusable).map(s => s.type_key)))

      let targetParentId: string | null = null
      let targetParentDetail: EntryDetail | null = null
      if (parentParam) {
        targetParentDetail = parentInfo as EntryDetail
        targetParentId = targetParentDetail.id
      } else {
        targetParentId = (parentInfo as { rootId: string | null }).rootId
      }

      const scope = targetParentId
        ? { kind: "entry" as const, id: targetParentId }
        : { kind: "space" as const, id: user.space_id }
      const targetCaps = await policy.capabilities(scope, user.principal_id, controller.signal)
      if (controller.signal.aborted) return

      setParentDetail(targetParentDetail)
      setResolvedParentId(targetParentId)
      setCaps(targetCaps)

      if (targetParentDetail && targetParentDetail.archived_at !== null) {
        setPermissionBlocked("This parent entry is archived and cannot accept new child entries.")
        setLoading(false)
        return
      }
      if (!targetCaps.actions.includes("create")) {
        setPermissionBlocked("You do not have permission to create entries under this parent.")
        setLoading(false)
        return
      }

      const latest = latestSchemasByType(schemaList.schemas)
      setAvailableSchemas(latest)

      if (latest.length === 0) {
        setActiveSchema(null)
        setLoading(false)
        return
      }

      const chosen = latest.find(s => s.type_key === "article") ?? latest[0]!
      const initialDraft = buildInitialDraftForCreate(chosen)
      setSelectedTypeKey(chosen.type_key)
      setActiveSchema(chosen)
      setSlugTouched(false)
      setContentTitleTouched(false)
      setDoc({ title: "", slug: "", draft: initialDraft })
      setBaseline(buildComparableSnapshot(chosen, "", "", initialDraft))
      setLoading(false)
    }

    async function loadEdit() {
      if (!routeEntryId) {
        setLoadError({ status: 404, message: "Entry ID is missing." })
        setLoading(false)
        return
      }

      const detail = await entries.getEntry(routeEntryId, controller.signal)
      if (controller.signal.aborted) return

      const [schemaDetail, schemaList, entryCaps] = await Promise.all([
        schemas.getSchema(
          detail.type_key,
          { version: detail.schema_version, entry_id: detail.id },
          controller.signal,
        ),
        schemas.listSchemas({}, controller.signal).catch(() => ({ policy_version: 0, schemas: [] })),
        policy.capabilities({ kind: "entry", id: detail.id }, user.principal_id, controller.signal),
      ])
      if (controller.signal.aborted) return

      const reusable = new Set(schemaList.schemas.filter(s => s.reusable).map(s => s.type_key))
      if (schemaDetail.reusable) reusable.add(schemaDetail.type_key)
      setReusableTypeKeys(reusable)

      const initialDraft = buildInitialDraftFromEntry(schemaDetail, detail.content)
      setEntryDetail(detail)
      setActiveSchema(schemaDetail)
      setCaps(entryCaps)
      setDoc({ title: detail.title, slug: detail.slug, draft: initialDraft })
      setBaseline(buildComparableSnapshot(schemaDetail, detail.title, detail.slug, initialDraft))
      setLoading(false)
    }

    const task = mode === "create" ? loadCreate() : loadEdit()
    task.catch(err => {
      if (controller.signal.aborted) return
      if (err instanceof EntriesError || err instanceof SchemasError) {
        setLoadError({ status: err.status, message: err.message })
      } else {
        setLoadError({ status: 500, message: "Could not load form data. Check your connection and retry." })
      }
      setLoading(false)
    })

    return () => controller.abort()
  }, [mode, routeEntryId, parentParam, entries, schemas, policy, user.space_id, user.principal_id, reloadTick, resetHistory])

  const isRootEntry = mode === "edit" && entryDetail !== null && entryDetail.parent_id === null
  const isArchived = mode === "edit" && entryDetail !== null && entryDetail.archived_at !== null
  const editable = mode === "create"
    ? !permissionBlocked && activeSchema !== null
    : Boolean(caps?.can_edit) && !isArchived && activeSchema !== null
  const leaseId = mode === "edit" && !loading && !loadError && !isArchived && entryDetail?.id === routeEntryId
    ? routeEntryId ?? null : null
  const lease = useEditLease(entries, leaseId, editable, version => {
    if (entryDetail && version !== entryDetail.version) showConflict()
  })
  const canEditForm = editable && (mode === "create" || (!!leaseId && lease.lock?.kind === "held"))

  const currentSnapshot = useMemo(
    () => (activeSchema ? buildComparableSnapshot(activeSchema, title, slug, draft) : null),
    [activeSchema, title, slug, draft],
  )
  const isDirty = useMemo(
    () => editable && isSnapshotDirty(baseline, currentSnapshot),
    [editable, baseline, currentSnapshot],
  )

  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty

  const fieldIndex = useMemo(
    () => (activeSchema ? buildFieldTargetIndex(activeSchema, draft.values) : new Map()),
    [activeSchema, draft.values],
  )

  const unknownKeys = useMemo(
    () => (activeSchema ? findUnknownKeys(activeSchema, draft.values) : []),
    [activeSchema, draft.values],
  )

  // In-app navigation guard via React Router Data Router `useBlocker`.
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!isDirtyRef.current) return false
    const bypass = (nextLocation.state as { bypassUnsavedGuard?: boolean } | null)?.bypassUnsavedGuard === true
    if (bypass) return false
    return currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search
  })

  // Browser unload / reload / tab-close guard.
  useEffect(() => {
    if (!isDirty) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [isDirty])

  const clearPointerError = useCallback((pointer: string) => {
    setFieldErrors(prev => {
      let changed = false
      const next: FieldErrorMap = {}
      for (const [k, v] of Object.entries(prev)) {
        if (k === pointer || k.startsWith(`${pointer}/`)) {
          changed = true
          continue
        }
        next[k] = v
      }
      return changed ? next : prev
    })
  }, [])

  function handleSelectType(nextTypeKey: string) {
    const nextSchema = availableSchemas.find(s => s.type_key === nextTypeKey)
    if (!nextSchema) return
    setSelectedTypeKey(nextTypeKey)
    setActiveSchema(nextSchema)
    setFieldErrors({})
    setSummaryErrors([])
    setNotice("")
    setCollapsedParts(new Set())
    resetHistory()

    const nextDraft = buildInitialDraftForCreate(nextSchema)
    const hasEditableTitleField = nextSchema.fields.some(f => f.key === "title" && f.kind === "text" && f.editable)
    if (title && hasEditableTitleField) {
      nextDraft.values = updateValueAtKeys(nextDraft.values, ["title"], { present: true, value: title })
    }
    setContentTitleTouched(false)
    setDoc({ title, slug, draft: nextDraft })
    setBaseline(buildComparableSnapshot(nextSchema, "", "", buildInitialDraftForCreate(nextSchema)))
  }

  function handleEntryTitleChange(nextTitle: string) {
    const cur = docRef.current
    let nextSlug = cur.slug
    let nextValues = cur.draft.values

    clearPointerError("/title")
    if (mode === "create") {
      if (!slugTouched) {
        nextSlug = suggestSlug(nextTitle)
        clearPointerError("/slug")
      }
      const titleField = activeSchema?.fields.find(f => f.key === "title" && f.kind === "text" && f.editable)
      if (titleField && !contentTitleTouched) {
        nextValues = nextTitle === "" && !titleField.required
          ? updateValueAtKeys(nextValues, ["title"], { present: false })
          : updateValueAtKeys(nextValues, ["title"], { present: true, value: nextTitle })
        clearPointerError("/content/title")
      }
    }

    const domId = pointerToDomId("/title")
    commitDocChange(
      {
        title: nextTitle,
        slug: nextSlug,
        draft: { ...cur.draft, values: nextValues },
      },
      {
        structural: false,
        coalesceKey: "/title",
        focusOnUndo: { kind: "dom-id", domId },
      },
    )
  }

  function handleSlugChange(nextSlug: string) {
    if (mode === "create") setSlugTouched(true)
    clearPointerError("/slug")
    const cur = docRef.current
    const domId = pointerToDomId("/slug")
    commitDocChange(
      { ...cur, slug: nextSlug },
      {
        structural: false,
        coalesceKey: "/slug",
        focusOnUndo: { kind: "dom-id", domId },
      },
    )
  }

  const handleFieldValueChange = useCallback((
    keyPath: PathSegment[],
    pointer: string,
    update: { present: true, value: unknown } | { present: false },
    options?: { structural?: boolean },
  ) => {
    if (mode === "create" && pointer === "/content/title") {
      setContentTitleTouched(true)
    }
    const cur = docRef.current
    const nextValues = updateValueAtKeys(cur.draft.values, keyPath, update)
    const domId = pointerToDomId(pointer)
    const structural = options?.structural === true
    commitDocChange(
      { ...cur, draft: { ...cur.draft, values: nextValues } },
      {
        structural,
        coalesceKey: structural ? undefined : pointer,
        focusOnUndo: { kind: "dom-id", domId },
        focusAfter: structural ? undefined : null,
      },
    )
    clearPointerError(pointer)
  }, [mode, commitDocChange, clearPointerError])

  const handleIntegerChange = useCallback((
    keyPath: PathSegment[],
    pointer: string,
    rawKey: string,
    raw: string,
  ) => {
    const cur = docRef.current
    const nextRaw = { ...cur.draft.rawIntegers, [rawKey]: raw }
    const trimmed = raw.trim()
    const nextValues = trimmed === ""
      ? updateValueAtKeys(cur.draft.values, keyPath, { present: false })
      : updateValueAtKeys(cur.draft.values, keyPath, { present: true, value: trimmed })
    const domId = pointerToDomId(pointer)
    commitDocChange(
      { ...cur, draft: { values: nextValues, rawIntegers: nextRaw } },
      {
        structural: false,
        coalesceKey: rawKey,
        focusOnUndo: { kind: "dom-id", domId },
      },
    )
    clearPointerError(pointer)
  }, [commitDocChange, clearPointerError])

  const handleStructuralValuesChange = useCallback((
    nextValues: Record<string, unknown>,
    focusAfter: FocusTarget,
    focusOnUndo: FocusTarget,
    clearErrorPrefix?: string,
  ) => {
    const cur = docRef.current
    commitDocChange(
      { ...cur, draft: { ...cur.draft, values: nextValues } },
      {
        structural: true,
        focusAfter,
        focusOnUndo,
      },
    )
    if (clearErrorPrefix) clearPointerError(clearErrorPrefix)
  }, [commitDocChange, clearPointerError])

  function expandPartsForPointer(pointer: string) {
    if (!activeSchema || !pointer) return
    const ancestorIds = findPartIdsAlongPointer(activeSchema.fields, docRef.current.draft.values, pointer)
    if (ancestorIds.length === 0) return
    setCollapsedParts(prev => {
      let changed = false
      const next = new Set(prev)
      for (const id of ancestorIds) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : prev
    })
  }

  function focusFieldByDomId(domId: string | null, pointer?: string) {
    if (pointer) expandPartsForPointer(pointer)
    if (!domId) return
    requestAnimationFrame(() => {
      const el = document.getElementById(domId)
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" })
        el.focus()
      }
    })
  }

  function mapServerError(err: EntriesError) {
    if (err.path) expandPartsForPointer(err.path)
    const target = matchPointerTarget(fieldIndex, err.path, err.code)
    const inlineMessage = humanizeValidationMessage(err.code, target?.field, err.message)

    if (target) {
      setFieldErrors({ [target.pointer]: inlineMessage })
      setSummaryErrors([{
        pointer: err.path || target.pointer,
        domId: target.domId,
        label: target.label,
        message: inlineMessage,
        code: err.code,
      }])
    } else {
      setFieldErrors({})
      setSummaryErrors([{
        pointer: err.path,
        domId: null,
        label: err.path ? `Field (${err.path})` : "Form",
        message: err.message || inlineMessage,
        code: err.code,
      }])
    }

    setPermissionErrorOnSubmit(err.status === 403)
    requestAnimationFrame(() => errorSummaryRef.current?.focus())
  }

  function showConflict() {
    if (!entryDetail || !activeSchema) return
    setConflict({
      staleVersion: entryDetail.version,
      copyJson: JSON.stringify({
        title,
        ...(entryDetail.parent_id !== null ? { slug } : {}),
        content: serializeContentForSubmit(activeSchema, draft),
      }, null, 2),
      copied: false,
      showCopyPanel: false,
      resolving: false,
    })
    requestAnimationFrame(() => conflictRef.current?.focus())
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting || conflict || !activeSchema || !canEditForm) return
    if (mode === "edit" && !lease.canSave()) return

    setSubmitting(true)
    setFieldErrors({})
    setSummaryErrors([])
    setPermissionErrorOnSubmit(false)
    setNotice("")
    setConflict(null)

    const content = serializeContentForSubmit(activeSchema, draft)
    const controller = new AbortController()

    try {
      if (mode === "create") {
        const created = await entries.createEntry({
          ...(resolvedParentId ? { parent_id: resolvedParentId } : {}),
          type_key: activeSchema.type_key,
          schema_version: activeSchema.version,
          slug: slug.trim(),
          title: title.trim(),
          content,
        }, controller.signal)
        if (controller.signal.aborted) return

        isDirtyRef.current = false
        setSubmitting(false)
        navigate(`/entries/${encodeURIComponent(created.id)}/edit`, {
          replace: true,
          state: {
            bypassUnsavedGuard: true,
            flashNotice: `Created “${entryDisplayTitle(created)}”.`,
          },
        })
      } else if (entryDetail) {
        const payload = {
          expected_version: entryDetail.version,
          content,
          title,
          ...(entryDetail.parent_id !== null ? { slug } : {}),
        }
        const saved = await entries.saveDraft(entryDetail.id, payload, controller.signal)
        if (controller.signal.aborted) return

        const refreshedDraft = buildInitialDraftFromEntry(activeSchema, saved.content)
        setEntryDetail(saved)
        setDoc({ title: saved.title, slug: saved.slug, draft: refreshedDraft })
        setBaseline(buildComparableSnapshot(activeSchema, saved.title, saved.slug, refreshedDraft))
        setNotice(`Draft saved (version ${saved.version}).`)
        setSubmitting(false)
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setSubmitting(false)

      if (entryDetail && (!(err instanceof EntriesError) || err.code === "lease_held" || err.status >= 500)) {
        return lease.saveFailed(err)
      }
      if (err instanceof EntriesError) {
        if (entryDetail && err.code === "version_conflict") return showConflict()
        mapServerError(err)
      } else {
        setSummaryErrors([{
          pointer: "",
          domId: null,
          label: "Form",
          message: "Could not save draft. Check your connection and try again.",
          code: "network_error",
        }])
        requestAnimationFrame(() => errorSummaryRef.current?.focus())
      }
    }
  }

  async function handleConflictReloadLatest() {
    if (!entryDetail || !conflict || conflict.resolving) return
    setConflict(prev => (prev ? { ...prev, resolving: true } : null))
    const controller = new AbortController()
    try {
      schemas.clearCache()
      const latest = await entries.getEntry(entryDetail.id, controller.signal)
      const [latestSchema, latestCaps] = await Promise.all([
        schemas.getSchema(latest.type_key, { version: latest.schema_version, entry_id: latest.id }, controller.signal),
        policy.capabilities({ kind: "entry", id: latest.id }, user.principal_id, controller.signal),
      ])
      if (controller.signal.aborted) return

      const freshDraft = buildInitialDraftFromEntry(latestSchema, latest.content)
      setEntryDetail(latest)
      setActiveSchema(latestSchema)
      setCaps(latestCaps)
      setDoc({ title: latest.title, slug: latest.slug, draft: freshDraft })
      setBaseline(buildComparableSnapshot(latestSchema, latest.title, latest.slug, freshDraft))
      resetHistory()
      setConflict(null)
      setFieldErrors({})
      setSummaryErrors([])
      setNotice(`Loaded latest server state (version ${latest.version}).`)
    } catch (err) {
      if (controller.signal.aborted) return
      setConflict(prev => (prev ? { ...prev, resolving: false } : null))
      setSummaryErrors([{
        pointer: "",
        domId: null,
        label: "Conflict",
        message: err instanceof Error ? err.message : "Could not load latest version.",
        code: "reload_failed",
      }])
    }
  }

  async function handleConflictKeepEdits() {
    if (!entryDetail || !conflict || conflict.resolving) return
    setConflict(prev => (prev ? { ...prev, resolving: true } : null))
    const controller = new AbortController()
    try {
      schemas.clearCache()
      const latest = await entries.getEntry(entryDetail.id, controller.signal)
      const [latestSchema, latestCaps] = await Promise.all([
        schemas.getSchema(latest.type_key, { version: latest.schema_version, entry_id: latest.id }, controller.signal),
        policy.capabilities({ kind: "entry", id: latest.id }, user.principal_id, controller.signal),
      ])
      if (controller.signal.aborted) return

      // Retain all user edits while updating expected_version & refreshing read-only display fields from latest!
      const mergedValues = mergeServerReadOnlyFields(latestSchema.fields, draft.values, latest.content)
      const latestServerDraft = buildInitialDraftFromEntry(latestSchema, latest.content)
      setEntryDetail(latest)
      setActiveSchema(latestSchema)
      setCaps(latestCaps)
      setDoc(prev => ({ ...prev, draft: { ...prev.draft, values: mergedValues } }))
      setBaseline(buildComparableSnapshot(latestSchema, latest.title, latest.slug, latestServerDraft))
      setConflict(null)
      setFieldErrors({})
      setSummaryErrors([])
      setNotice(`Rebased onto version ${latest.version} while keeping your edits. Review and save draft when ready.`)
    } catch (err) {
      if (controller.signal.aborted) return
      setConflict(prev => (prev ? { ...prev, resolving: false } : null))
      setSummaryErrors([{
        pointer: "",
        domId: null,
        label: "Conflict",
        message: err instanceof Error ? err.message : "Could not refresh latest version.",
        code: "reload_failed",
      }])
    }
  }

  async function handleConflictCopyEdits() {
    if (!conflict) return
    let copied = false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(conflict.copyJson)
        copied = true
      }
    } catch {
      copied = false
    }
    setConflict(prev => (prev ? { ...prev, copied, showCopyPanel: true } : null))
  }

  function handleReloadPermissions() {
    schemas.clearCache()
    setReloadTick(t => t + 1)
  }

  function handleFormKeyDown(e: React.KeyboardEvent) {
    if (!canEditForm || submitting || (e.target as Element).closest("dialog, .workflow-panel")) return
    const key = e.key.toLowerCase()
    if ((e.metaKey || e.ctrlKey) && !e.altKey && key === "z") {
      if (e.shiftKey) {
        if (history.future.length > 0) {
          e.preventDefault()
          handleRedo()
        }
      } else if (history.past.length > 0) {
        e.preventDefault()
        handleUndo()
      }
    } else if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && key === "y") {
      if (history.future.length > 0) {
        e.preventDefault()
        handleRedo()
      }
    }
  }

  const backToExplorerPath = mode === "create"
    ? (parentDetail ? `/entries/${encodeURIComponent(parentDetail.id)}` : "/entries")
    : (entryDetail && entryDetail.parent_id !== null ? `/entries/${encodeURIComponent(entryDetail.id)}` : "/entries")

  const displayBreadcrumbs = useMemo(() => {
    const source = mode === "create" ? parentDetail : entryDetail
    if (!source) return []
    const crumbs = source.breadcrumbs.filter((c, idx) => !(idx === 0 && c.slug === ""))
    if (mode === "create" && source.parent_id !== null) {
      return [...crumbs, { id: source.id, slug: source.slug, title: source.title, type_key: source.type_key }]
    }
    return crumbs
  }, [mode, parentDetail, entryDetail])

  const pageHeading = mode === "create"
    ? "New entry"
    : (entryDetail ? `Edit ${entryDisplayTitle(entryDetail)}` : "Edit entry")

  const titleDomId = pointerToDomId("/title")
  const slugDomId = pointerToDomId("/slug")
  const typeDomId = pointerToDomId("/type_key")

  return <div className="entry-form-page" onKeyDown={handleFormKeyDown}>
    <div className="entry-form-top-row">
      <div className="entry-form-title-block">
        <Heading>{pageHeading}</Heading>
        {!loading && !loadError && (
          <div className="entry-form-status-row">
            {entryDetail && (
              <span className={`entry-badge entry-badge-${entryStatus(entryDetail).toLowerCase().replace(/[^a-z]+/g, "-")}`}>
                {entryStatus(entryDetail)}
              </span>
            )}
            {activeSchema && (
              <span className="entry-form-meta-chip">
                {activeSchema.label} (<code>{activeSchema.type_key}</code> v{activeSchema.version})
              </span>
            )}
            {entryDetail && (
              <span className="entry-form-meta-chip">Version {entryDetail.version}</span>
            )}
            {(canEditForm || isDirty) && (
              <span className={isDirty ? "form-dirty-badge dirty" : "form-dirty-badge clean"} role="status">
                {isDirty ? "Unsaved changes" : "No unsaved changes"}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="entry-form-top-actions">
        {!loading && !loadError && canEditForm && (
          <div className="entry-form-history-bar" role="group" aria-label="Edit history">
            <button
              type="button"
              className="entry-form-history-btn"
              disabled={history.past.length === 0 || submitting}
              title="Undo (Ctrl+Z / Cmd+Z)"
              onClick={handleUndo}
            >
              <Undo2 aria-hidden="true" /> Undo
            </button>
            <button
              type="button"
              className="entry-form-history-btn"
              disabled={history.future.length === 0 || submitting}
              title="Redo (Ctrl+Shift+Z / Cmd+Shift+Z)"
              onClick={handleRedo}
            >
              <Redo2 aria-hidden="true" /> Redo
            </button>
          </div>
        )}
        <Link to={backToExplorerPath} className="entries-secondary-btn entry-form-back-link">
          <ArrowLeft /> Back to Content
        </Link>
      </div>
      {mode === "edit" && entryDetail && currentSnapshot && caps && !loading && !loadError && (
        <Preview key={entryDetail.id} entries={entries} entry={entryDetail}
          permitted={caps.actions.includes("preview")} saving={submitting}
          changes={isDirty && !conflict ? currentSnapshot : null}
          onInvalid={mapServerError} onConflict={showConflict} />
      )}
    </div>

    {leaseId && lease.lock && <EditLock lock={lease.lock} retry={lease.retry}
      admin={!!caps?.actions.includes("admin")} editable={editable} />}

    {mode === "edit" && entryDetail && !loading && !loadError && (
      <Publication key={`${entryDetail.id}:${entryDetail.version}`} entry={entryDetail} entries={entries}
        editable={editable} permitted={!!caps?.actions.includes("publish")} dirty={isDirty} saving={submitting}
        refresh={() => {
          setNotice("")
          handleReloadPermissions()
        }}
        updated={(updated, message) => {
          setEntryDetail(updated)
          setNotice(message)
        }} />
    )}

    {mode === "edit" && entryDetail && activeSchema && caps && !loading && !loadError && <>
      <WorkflowPanel title="Discussions">
        <Discussions key={entryDetail.draft_revision_id} api={entries.workflow} entry={entryDetail}
          fields={activeSchema.fields} principal={user.principal_id}
          moderate={caps.actions.includes("review") || caps.actions.includes("admin")} />
      </WorkflowPanel>
      <WorkflowPanel title="Schedule">
        <SchedulePanel key={entryDetail.id + entryDetail.version} api={entries.workflow} entry={entryDetail}
          permitted={caps.actions.includes("publish")} dirty={isDirty || submitting} />
      </WorkflowPanel>
    </>}

    <nav className="entries-breadcrumbs" aria-label="Entry breadcrumb">
      <ol>
        <li><Link to="/entries">Space root</Link></li>
        {displayBreadcrumbs.map(crumb => (
          <li key={crumb.id}>
            <ChevronRight aria-hidden="true" />
            <Link to={`/entries/${encodeURIComponent(crumb.id)}`}>
              <bdi>{crumb.title || crumb.slug}</bdi>
            </Link>
          </li>
        ))}
        <li>
          <ChevronRight aria-hidden="true" />
          <span aria-current="page">
            {mode === "create"
              ? "New entry"
              : (entryDetail ? <bdi>{entryDisplayTitle(entryDetail)}</bdi> : "Edit")}
          </span>
        </li>
      </ol>
    </nav>

    {loading ? (
      <section className="entry-form-state" role="status">
        <LoaderCircle className="spin" />
        <p>Loading schema and entry…</p>
      </section>
    ) : loadError ? (
      <section className="entry-form-state" role="alert">
        <ShieldAlert aria-hidden="true" />
        <h2>{loadError.status === 404 ? "Entry unavailable" : "Could not load form"}</h2>
        <p>{loadError.message}</p>
        <div className="entries-empty-actions">
          <Link to="/entries" className="action">Back to Space root</Link>
          <button type="button" className="entries-secondary-btn" onClick={() => setReloadTick(t => t + 1)}>
            <RefreshCw /> Retry
          </button>
        </div>
      </section>
    ) : permissionBlocked ? (
      <section className="entry-form-state" role="alert">
        <ShieldAlert aria-hidden="true" />
        <h2>Creation not permitted</h2>
        <p>{permissionBlocked}</p>
        <div className="entries-empty-actions">
          <Link to={backToExplorerPath} className="action">Back to Content</Link>
          <Link to="/access">View access</Link>
        </div>
      </section>
    ) : !activeSchema ? (
      <section className="entry-form-state">
        <ShieldAlert aria-hidden="true" />
        <h2>No content types available</h2>
        <p>No permitted content schemas are available for your account in this Space.</p>
        <div className="entries-empty-actions">
          <Link to="/entries" className="entries-secondary-btn">Back to Content</Link>
          <Link to="/access">View access</Link>
        </div>
      </section>
    ) : (
      <>
        {mode === "edit" && isArchived && (
          <div className="entries-alert entry-form-banner" role="status">
            <p><Lock aria-hidden="true" /> This entry is archived. Fields are shown read-only and cannot be saved.</p>
          </div>
        )}
        {mode === "edit" && !isArchived && !caps?.can_edit && (
          <div className="entry-form-readonly-banner" role="status">
            <Lock aria-hidden="true" />
            <p>Read-only view: you have permission to view this draft, but not to edit it.</p>
          </div>
        )}

        {notice && (
          <div className="entries-notice entry-form-banner" role="status">{notice}</div>
        )}

        {conflict && (
          <div
            ref={conflictRef}
            tabIndex={-1}
            className="entry-form-conflict"
            role="alert"
            aria-labelledby="conflict-banner-title"
          >
            <div className="entry-form-conflict-head">
              <AlertTriangle aria-hidden="true" />
              <h2 id="conflict-banner-title">Version conflict (409)</h2>
            </div>
            <p>
              This entry changed on the server while you were editing version {conflict.staleVersion}.
              Your unsaved inputs have been preserved below so nothing is lost.
            </p>
            <div className="entry-form-conflict-actions">
              <button
                type="button"
                className="action"
                disabled={conflict.resolving || !canEditForm}
                onClick={() => void handleConflictKeepEdits()}
              >
                {conflict.resolving ? <><LoaderCircle className="spin" />Checking…</> : "Keep my edits on latest version"}
              </button>
              <button
                type="button"
                className="entries-secondary-btn"
                disabled={conflict.resolving}
                onClick={() => void handleConflictReloadLatest()}
              >
                <RefreshCw /> Reload latest server state
              </button>
              <button
                type="button"
                className="entries-secondary-btn"
                disabled={conflict.resolving}
                onClick={() => void handleConflictCopyEdits()}
              >
                {conflict.copied ? <><Check /> Copied edits (JSON)</> : <><Copy /> Copy my edits (JSON)</>}
              </button>
            </div>
            {conflict.showCopyPanel && (
              <div className="entry-form-conflict-copy">
                <label htmlFor="conflict-edits-json">
                  {conflict.copied ? "Copied to clipboard — your unsaved edits (JSON)" : "Your unsaved edits (JSON)"}
                </label>
                <textarea
                  id="conflict-edits-json"
                  readOnly
                  rows={8}
                  value={conflict.copyJson}
                  onFocus={e => e.currentTarget.select()}
                />
              </div>
            )}
          </div>
        )}

        {summaryErrors.length > 0 && (
          <div
            ref={errorSummaryRef}
            tabIndex={-1}
            className="entry-form-error-summary"
            role="alert"
            aria-labelledby="error-summary-title"
          >
            <h2 id="error-summary-title">There is a problem</h2>
            <ul>
              {summaryErrors.map((item, idx) => (
                <li key={`${item.pointer}-${idx}`}>
                  {item.domId ? (
                    <button
                      type="button"
                      className="error-summary-link"
                      onClick={() => focusFieldByDomId(item.domId, item.pointer)}
                    >
                      <strong>{item.label}:</strong> {item.message}
                    </button>
                  ) : (
                    <span><strong>{item.label}:</strong> {item.message}</span>
                  )}
                  {item.pointer && <code className="error-summary-path">{item.pointer}</code>}
                </li>
              ))}
            </ul>
            {permissionErrorOnSubmit && (
              <div className="error-summary-actions">
                <button type="button" className="entries-small-btn" onClick={handleReloadPermissions}>
                  <RefreshCw /> Reload latest permissions
                </button>
              </div>
            )}
          </div>
        )}

        <form className="entry-form" noValidate onSubmit={e => void handleSubmit(e)}>
          <section className="entry-form-section" aria-labelledby="entry-meta-heading">
            <h2 id="entry-meta-heading">Entry settings</h2>

            {mode === "create" && (
              <p className="entry-form-parent-note">
                Parent: <strong><bdi>{parentDetail ? entryDisplayTitle(parentDetail) : "Space root"}</bdi></strong>
                {parentDetail && <> (<code><bdi>/{parentDetail.slug}</bdi></code>)</>}
              </p>
            )}

            {mode === "create" && (
              <div className={`form-field${fieldErrors["/type_key"] ? " form-field-invalid" : ""}`}>
                <div className="form-field-header">
                  <label htmlFor={typeDomId}>Content type</label>
                  <span className="form-field-badges">
                    <span className="form-badge form-badge-required">Required</span>
                    {activeSchema.reusable && <span className="form-badge form-badge-kind">Reusable</span>}
                  </span>
                </div>
                <select
                  id={typeDomId}
                  value={selectedTypeKey}
                  disabled={submitting}
                  aria-required="true"
                  aria-invalid={fieldErrors["/type_key"] ? "true" : undefined}
                  aria-describedby={fieldErrors["/type_key"] ? `${typeDomId}--error ${typeDomId}--help` : `${typeDomId}--help`}
                  onChange={e => handleSelectType(e.target.value)}
                >
                  {availableSchemas.map(s => (
                    <option key={`${s.type_key}@${s.version}`} value={s.type_key}>
                      {s.label} ({s.type_key} v{s.version}){s.reusable ? " — reusable" : ""}
                    </option>
                  ))}
                </select>
                <p id={`${typeDomId}--help`} className="form-field-help">
                  {activeSchema.help || `Schema ${activeSchema.type_key} v${activeSchema.version}.`}
                </p>
                {fieldErrors["/type_key"] && (
                  <p id={`${typeDomId}--error`} className="form-field-error" role="alert">{fieldErrors["/type_key"]}</p>
                )}
              </div>
            )}

            <div className={`form-field${!canEditForm ? " form-field-readonly" : ""}${fieldErrors["/title"] ? " form-field-invalid" : ""}`}>
              <div className="form-field-header">
                <label htmlFor={titleDomId}>Entry title</label>
                <span className="form-field-badges">
                  <span className="form-badge form-badge-required">Required</span>
                  {!canEditForm && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
                </span>
              </div>
              <p id={`${titleDomId}--help`} className="form-field-help">
                Display title shown in the Content explorer and breadcrumbs.
              </p>
              <input
                id={titleDomId}
                type="text"
                value={title}
                maxLength={256}
                disabled={!canEditForm || submitting}
                aria-required="true"
                aria-invalid={fieldErrors["/title"] ? "true" : undefined}
                aria-describedby={fieldErrors["/title"] ? `${titleDomId}--error ${titleDomId}--help` : `${titleDomId}--help`}
                onChange={e => handleEntryTitleChange(e.target.value)}
              />
              {fieldErrors["/title"] && (
                <p id={`${titleDomId}--error`} className="form-field-error" role="alert">{fieldErrors["/title"]}</p>
              )}
            </div>

            <div className={`form-field${(!canEditForm || isRootEntry) ? " form-field-readonly" : ""}${fieldErrors["/slug"] ? " form-field-invalid" : ""}`}>
              <div className="form-field-header">
                <label htmlFor={slugDomId}>Slug</label>
                <span className="form-field-badges">
                  {!isRootEntry && <span className="form-badge form-badge-required">Required</span>}
                  {(!canEditForm || isRootEntry) && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
                </span>
              </div>
              <p id={`${slugDomId}--help`} className="form-field-help">
                {isRootEntry
                  ? "The Space root entry always uses an empty slug."
                  : "Single URL path segment without slashes, spaces, or dot segments."}
              </p>
              <input
                id={slugDomId}
                type="text"
                value={slug}
                maxLength={128}
                disabled={!canEditForm || isRootEntry || submitting}
                aria-required={!isRootEntry ? "true" : undefined}
                aria-invalid={fieldErrors["/slug"] ? "true" : undefined}
                aria-describedby={fieldErrors["/slug"] ? `${slugDomId}--error ${slugDomId}--help` : `${slugDomId}--help`}
                onChange={e => handleSlugChange(e.target.value)}
              />
              {fieldErrors["/slug"] && (
                <p id={`${slugDomId}--error`} className="form-field-error" role="alert">{fieldErrors["/slug"]}</p>
              )}
            </div>
          </section>

          <section className="entry-form-section" aria-labelledby="entry-content-heading">
            <div className="entry-form-section-head">
              <div>
                <h2 id="entry-content-heading">{activeSchema.label} fields</h2>
                {activeSchema.help && <p className="entry-form-section-help">{activeSchema.help}</p>}
              </div>
              <span className="entry-form-meta-chip">
                Schema <code>{activeSchema.type_key}</code> v{activeSchema.version}
              </span>
            </div>

            <div className="entry-form-fields">
              <ComposerProvider
                rootFields={activeSchema.fields}
                draft={draft}
                entries={entries}
                entryCache={entryCacheRef.current}
                reusableTypeKeys={reusableTypeKeys}
                collapsedParts={collapsedParts}
                onToggleCollapse={handleToggleCollapse}
                onStructuralValuesChange={handleStructuralValuesChange}
              >
                <SchemaFieldsRenderer
                  fields={activeSchema.fields}
                  draft={draft}
                  errors={fieldErrors}
                  formDisabled={!canEditForm || submitting}
                  onChangeValue={handleFieldValueChange}
                  onChangeInteger={handleIntegerChange}
                />
              </ComposerProvider>
            </div>

            {unknownKeys.length > 0 && (
              <div className="form-unknown-panel" aria-label="Preserved unknown fields">
                <h3>Preserved unknown fields</h3>
                <p className="form-preserved-note">
                  These unrecognized properties from the server are preserved untouched when you save.
                </p>
                {unknownKeys.map(item => (
                  <div key={item.pointer} className="form-preserved-box">
                    <div className="form-field-header">
                      <code>{item.pointer}</code>
                      <span className="form-badge form-badge-preserved">Preserved on save</span>
                    </div>
                    <pre className="form-preserved-json">{JSON.stringify(item.value, null, 2)}</pre>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="entry-form-actions">
            {canEditForm && (
              <button type="submit" className="action" disabled={submitting || !!conflict}>
                {submitting
                  ? <><LoaderCircle className="spin" />{mode === "create" ? "Creating…" : "Saving…"}</>
                  : mode === "create"
                    ? <><Plus />Create entry</>
                    : <><Save />Save draft</>}
              </button>
            )}
            <Link to={backToExplorerPath} className="entries-secondary-btn entry-form-cancel-link">
              {canEditForm ? "Cancel" : "Back to Content"}
            </Link>
          </div>
        </form>
      </>
    )}

    {blocker.state === "blocked" && (
      <UnsavedChangesDialog
        onStay={() => blocker.reset()}
        onLeave={() => blocker.proceed()}
      />
    )}
  </div>
}
