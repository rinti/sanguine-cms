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
  RefreshCw,
  Save,
  ShieldAlert,
} from "lucide-react"
import type { Identity } from "./api"
import { Heading } from "./components"
import {
  EntriesError,
  entryDisplayTitle,
  entryStatus,
  suggestSlug,
  type EntriesClient,
  type EntryDetail,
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
import {
  SchemasError,
  type PermittedField,
  type PermittedSchema,
  type SchemasClient,
} from "./schemas-api"
import "./entry-form.css"

interface SummaryErrorItem {
  pointer: string
  domId: string | null
  label: string
  message: string
  code: string
}

interface ConflictState {
  staleVersion: number
  message: string
  copyJson: string
  copied: boolean
  showCopyPanel: boolean
  resolving: boolean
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
  const [parentDetail, setParentDetail] = useState<EntryDetail | null>(null)
  const [resolvedParentId, setResolvedParentId] = useState<string | null>(null)
  const [selectedTypeKey, setSelectedTypeKey] = useState<string>("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [contentTitleTouched, setContentTitleTouched] = useState(false)

  // Shared / Edit mode state
  const [entryDetail, setEntryDetail] = useState<EntryDetail | null>(null)
  const [activeSchema, setActiveSchema] = useState<PermittedSchema | null>(null)
  const [caps, setCaps] = useState<Powers | null>(null)

  const [title, setTitle] = useState("")
  const [slug, setSlug] = useState("")
  const [draft, setDraft] = useState<DraftContentState>({ values: {}, rawIntegers: {} })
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

  useEffect(() => {
    if (flashNotice) setNotice(flashNotice)
  }, [flashNotice])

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

    async function loadCreate() {
      const [schemaList, parentInfo] = await Promise.all([
        schemas.listSchemas({}, controller.signal),
        parentParam
          ? entries.getEntry(parentParam, controller.signal)
          : entries.listChildren({ limit: 1, offset: 0 }, controller.signal).then(page => ({ rootId: page.parent_id })),
      ])
      if (controller.signal.aborted) return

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
      setTitle("")
      setSlug("")
      setSlugTouched(false)
      setContentTitleTouched(false)
      setDraft(initialDraft)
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

      const [schemaDetail, entryCaps] = await Promise.all([
        schemas.getSchema(
          detail.type_key,
          { version: detail.schema_version, entry_id: detail.id },
          controller.signal,
        ),
        policy.capabilities({ kind: "entry", id: detail.id }, user.principal_id, controller.signal),
      ])
      if (controller.signal.aborted) return

      const initialDraft = buildInitialDraftFromEntry(schemaDetail, detail.content)
      setEntryDetail(detail)
      setActiveSchema(schemaDetail)
      setCaps(entryCaps)
      setTitle(detail.title)
      setSlug(detail.slug)
      setDraft(initialDraft)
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
  }, [mode, routeEntryId, parentParam, entries, schemas, policy, user.space_id, user.principal_id, reloadTick])

  const isRootEntry = mode === "edit" && entryDetail !== null && entryDetail.parent_id === null
  const isArchived = mode === "edit" && entryDetail !== null && entryDetail.archived_at !== null
  const canEditForm = mode === "create"
    ? !permissionBlocked && activeSchema !== null
    : Boolean(caps?.can_edit) && !isArchived && activeSchema !== null

  const currentSnapshot = useMemo(
    () => (activeSchema ? buildComparableSnapshot(activeSchema, title, slug, draft) : null),
    [activeSchema, title, slug, draft],
  )
  const isDirty = useMemo(
    () => canEditForm && isSnapshotDirty(baseline, currentSnapshot),
    [canEditForm, baseline, currentSnapshot],
  )

  const isDirtyRef = useRef(isDirty)
  isDirtyRef.current = isDirty

  const fieldIndex = useMemo(
    () => (activeSchema ? buildFieldTargetIndex(activeSchema) : new Map()),
    [activeSchema],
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
      if (!Object.prototype.hasOwnProperty.call(prev, pointer)) return prev
      const next = { ...prev }
      delete next[pointer]
      return next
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

    const nextDraft = buildInitialDraftForCreate(nextSchema)
    const hasEditableTitleField = nextSchema.fields.some(f => f.key === "title" && f.kind === "text" && f.editable)
    if (title && hasEditableTitleField) {
      nextDraft.values = updateValueAtKeys(nextDraft.values, ["title"], { present: true, value: title })
    }
    setContentTitleTouched(false)
    setDraft(nextDraft)
    setBaseline(buildComparableSnapshot(nextSchema, "", "", buildInitialDraftForCreate(nextSchema)))
  }

  function handleEntryTitleChange(nextTitle: string) {
    setTitle(nextTitle)
    clearPointerError("/title")
    if (mode === "create") {
      if (!slugTouched) {
        setSlug(suggestSlug(nextTitle))
        clearPointerError("/slug")
      }
      const titleField = activeSchema?.fields.find(f => f.key === "title" && f.kind === "text" && f.editable)
      if (titleField && !contentTitleTouched) {
        setDraft(prev => ({
          ...prev,
          values: nextTitle === "" && !titleField.required
            ? updateValueAtKeys(prev.values, ["title"], { present: false })
            : updateValueAtKeys(prev.values, ["title"], { present: true, value: nextTitle }),
        }))
        clearPointerError("/content/title")
      }
    }
  }

  function handleSlugChange(nextSlug: string) {
    setSlug(nextSlug)
    if (mode === "create") setSlugTouched(true)
    clearPointerError("/slug")
  }

  const handleFieldValueChange = useCallback((
    keyPath: string[],
    pointer: string,
    update: { present: true, value: unknown } | { present: false },
  ) => {
    if (mode === "create" && pointer === "/content/title") {
      setContentTitleTouched(true)
    }
    setDraft(prev => ({
      ...prev,
      values: updateValueAtKeys(prev.values, keyPath, update),
    }))
    clearPointerError(pointer)
  }, [mode, clearPointerError])

  const handleIntegerChange = useCallback((keyPath: string[], pointer: string, raw: string) => {
    setDraft(prev => {
      const nextRaw = { ...prev.rawIntegers, [pointer]: raw }
      const trimmed = raw.trim()
      const nextValues = trimmed === ""
        ? updateValueAtKeys(prev.values, keyPath, { present: false })
        : updateValueAtKeys(prev.values, keyPath, { present: true, value: trimmed })
      return { values: nextValues, rawIntegers: nextRaw }
    })
    clearPointerError(pointer)
  }, [clearPointerError])

  function focusFieldByDomId(domId: string | null) {
    if (!domId) return
    const el = document.getElementById(domId)
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" })
      el.focus()
    }
  }

  function mapServerError(err: EntriesError) {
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

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting || !activeSchema || !canEditForm) return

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
        setTitle(saved.title)
        setSlug(saved.slug)
        setDraft(refreshedDraft)
        setBaseline(buildComparableSnapshot(activeSchema, saved.title, saved.slug, refreshedDraft))
        setNotice(`Draft saved (version ${saved.version}).`)
        setSubmitting(false)
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setSubmitting(false)

      if (err instanceof EntriesError) {
        if (err.status === 409 && err.code === "version_conflict" && entryDetail) {
          // Preserve all user edits untouched!
          const snapshotForCopy = JSON.stringify({
            title,
            ...(entryDetail.parent_id !== null ? { slug } : {}),
            content,
          }, null, 2)
          setConflict({
            staleVersion: entryDetail.version,
            message: err.message,
            copyJson: snapshotForCopy,
            copied: false,
            showCopyPanel: false,
            resolving: false,
          })
          requestAnimationFrame(() => conflictRef.current?.focus())
          return
        }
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
      setTitle(latest.title)
      setSlug(latest.slug)
      setDraft(freshDraft)
      setBaseline(buildComparableSnapshot(latestSchema, latest.title, latest.slug, freshDraft))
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
      setDraft(prev => ({ ...prev, values: mergedValues }))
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

  return <div className="entry-form-page">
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
            {canEditForm && (
              <span className={isDirty ? "form-dirty-badge dirty" : "form-dirty-badge clean"} role="status">
                {isDirty ? "Unsaved changes" : "No unsaved changes"}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="entry-form-top-actions">
        <Link to={backToExplorerPath} className="entries-secondary-btn entry-form-back-link">
          <ArrowLeft /> Back to Content
        </Link>
      </div>
    </div>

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
                disabled={conflict.resolving}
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
                      onClick={() => focusFieldByDomId(item.domId)}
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
              <SchemaFieldsRenderer
                fields={activeSchema.fields}
                draft={draft}
                errors={fieldErrors}
                formDisabled={!canEditForm || submitting}
                onChangeValue={handleFieldValueChange}
                onChangeInteger={handleIntegerChange}
              />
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
              <button type="submit" className="action" disabled={submitting}>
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
