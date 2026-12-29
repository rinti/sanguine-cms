import { useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDown,
  ArrowUp,
  Link2,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react"
import { getEntryRefConstraints, type FocusTarget } from "./composer-state"
import {
  EntriesError,
  entryDisplayTitle,
  entryStatus,
  type EntriesClient,
  type EntrySummary,
} from "./entries-api"
import type { FieldErrorMap } from "./entry-form-fields"
import { describeFieldConstraints, pointerToDomId } from "./form-state"
import type { PermittedField } from "./schemas-api"

const MAX_PICKER_REQUESTS = 40
const MAX_PICKER_ENTRIES = 400

/**
 * Load authorized non-archived Entries across the current Space via `GET /v1/manage/entries`.
 */
export async function fetchSpaceEntries(
  entries: EntriesClient,
  signal: AbortSignal,
): Promise<EntrySummary[]> {
  const seen = new Map<string, EntrySummary>()
  const queue: (string | null)[] = [null]
  const visitedParents = new Set<string>()
  let requests = 0

  while (queue.length > 0 && requests < MAX_PICKER_REQUESTS && seen.size < MAX_PICKER_ENTRIES) {
    signal.throwIfAborted()
    const parentId = queue.shift()!
    const parentKey = parentId ?? "__root__"
    if (visitedParents.has(parentKey)) continue
    visitedParents.add(parentKey)

    let offset = 0
    while (requests < MAX_PICKER_REQUESTS && seen.size < MAX_PICKER_ENTRIES) {
      signal.throwIfAborted()
      requests++
      const page = await entries.listChildren(
        {
          ...(parentId ? { parent_id: parentId } : {}),
          include_archived: false,
          limit: 100,
          offset,
        },
        signal,
      )
      signal.throwIfAborted()

      // If this is the root query and root ID is exposed, also include root itself if readable.
      if (parentId === null && offset === 0 && page.parent_id && !seen.has(page.parent_id)) {
        try {
          requests++
          const rootDetail = await entries.getEntry(page.parent_id, signal)
          if (rootDetail.archived_at === null) {
            seen.set(rootDetail.id, rootDetail)
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") throw err
          // Ignore inaccessible root detail cleanly.
        }
      }

      for (const item of page.items) {
        if (item.archived_at !== null) continue
        if (!seen.has(item.id)) {
          seen.set(item.id, item)
          queue.push(item.id)
        }
      }

      if (!page.has_more || page.items.length === 0) break
      offset += page.items.length
    }
  }

  return Array.from(seen.values())
}

export interface EntryRefPickerDialogProps {
  title: string
  entries: EntriesClient
  reusableTypeKeys: ReadonlySet<string>
  allowedTypes: string[]
  reusableOnly: boolean
  excludeIds?: ReadonlySet<string>
  selectedId?: string
  onSelect: (entry: EntrySummary) => void
  onCancel: () => void
}

export function EntryRefPickerDialog({
  title,
  entries,
  reusableTypeKeys,
  allowedTypes,
  reusableOnly,
  excludeIds,
  selectedId,
  onSelect,
  onCancel,
}: EntryRefPickerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [items, setItems] = useState<EntrySummary[]>([])
  const [query, setQuery] = useState("")
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    searchRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError("")

    fetchSpaceEntries(entries, controller.signal)
      .then(all => {
        if (controller.signal.aborted) return
        setItems(all)
        setLoading(false)
      })
      .catch(err => {
        if (controller.signal.aborted) return
        if (err instanceof EntriesError) {
          setError(err.message)
        } else {
          setError("Could not load entries in this Space. Try again.")
        }
        setLoading(false)
      })

    return () => controller.abort()
  }, [entries, reloadTick])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return items.filter(entry => {
      if (entry.archived_at !== null) return false
      if (allowedTypes.length > 0 && !allowedTypes.includes(entry.type_key)) return false
      if (reusableOnly && !reusableTypeKeys.has(entry.type_key)) return false
      if (excludeIds && excludeIds.has(entry.id)) return false
      if (!needle) return true
      return (
        entry.title.toLowerCase().includes(needle) ||
        entry.slug.toLowerCase().includes(needle) ||
        entry.type_key.toLowerCase().includes(needle) ||
        entry.id.toLowerCase().includes(needle)
      )
    })
  }, [items, allowedTypes, reusableOnly, reusableTypeKeys, excludeIds, query])

  function dismiss() {
    if (dialogRef.current?.open) dialogRef.current.close()
    onCancel()
  }

  return <dialog
    ref={dialogRef}
    className="entries-dialog entry-picker-dialog"
    aria-labelledby="entry-picker-title"
    onCancel={event => {
      event.preventDefault()
      dismiss()
    }}
  >
    <div className="entry-picker-header">
      <h2 id="entry-picker-title">{title}</h2>
      <button
        type="button"
        className="composer-icon-btn"
        aria-label="Close entry picker"
        onClick={dismiss}
      >
        <X aria-hidden="true" />
      </button>
    </div>

    <div className="entry-picker-filters">
      <span className="form-badge form-badge-kind">Current Space only</span>
      {allowedTypes.length > 0 ? (
        <span className="form-badge form-badge-value">Types: {allowedTypes.join(", ")}</span>
      ) : (
        <span className="form-badge form-badge-value">Any content type</span>
      )}
      {reusableOnly && (
        <span className="form-badge form-badge-required">Reusable only</span>
      )}
    </div>

    <div className="entry-picker-search">
      <Search aria-hidden="true" />
      <input
        ref={searchRef}
        type="search"
        value={query}
        placeholder="Filter by title, slug, type, or ID…"
        aria-label="Filter entries"
        onChange={e => setQuery(e.target.value)}
      />
    </div>

    <div className="entry-picker-body">
      {loading ? (
        <div className="entry-picker-state" role="status">
          <LoaderCircle className="spin" aria-hidden="true" />
          <p>Loading Space entries…</p>
        </div>
      ) : error ? (
        <div className="entry-picker-state" role="alert">
          <p>{error}</p>
          <button type="button" className="entries-secondary-btn" onClick={() => setReloadTick(t => t + 1)}>
            <RefreshCw aria-hidden="true" /> Retry
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="entry-picker-state">
          <p>
            No matching entries found in this Space
            {allowedTypes.length > 0 ? ` for allowed types (${allowedTypes.join(", ")})` : ""}
            {reusableOnly ? " (reusable only)" : ""}.
          </p>
        </div>
      ) : (
        <ul className="entry-picker-list" aria-label="Matching entries">
          {filtered.map(entry => {
            const isSelected = entry.id === selectedId
            const status = entryStatus(entry)
            const isReusable = reusableTypeKeys.has(entry.type_key)
            return <li key={entry.id}>
              <button
                type="button"
                className={`entry-picker-option${isSelected ? " selected" : ""}`}
                onClick={() => {
                  if (dialogRef.current?.open) dialogRef.current.close()
                  onSelect(entry)
                }}
              >
                <span className="entry-picker-option-main">
                  <strong className="entry-picker-option-title"><bdi>{entryDisplayTitle(entry)}</bdi></strong>
                  <span className="entry-picker-option-meta">
                    <code>{entry.type_key}</code>
                    {entry.slug ? <> · <code><bdi>/{entry.slug}</bdi></code></> : " · Space root"}
                    <> · <code>{entry.id}</code></>
                  </span>
                </span>
                <span className="entry-picker-option-badges">
                  {isReusable && <span className="form-badge form-badge-kind">Reusable</span>}
                  <span className={`entry-badge entry-badge-${status.toLowerCase().replace(/[^a-z]+/g, "-")}`}>
                    {status}
                  </span>
                  {isSelected && <span className="form-badge form-badge-preserved">Selected</span>}
                </span>
              </button>
            </li>
          })}
        </ul>
      )}
    </div>

    <div className="entries-dialog-actions">
      <button type="button" className="entries-secondary-btn" onClick={dismiss}>
        Cancel
      </button>
    </div>
  </dialog>
}

export function useResolvedEntries(
  entries: EntriesClient,
  ids: string[],
  externalCache?: Map<string, EntrySummary | null>,
): Record<string, EntrySummary | null | undefined> {
  const [resolved, setResolved] = useState<Record<string, EntrySummary | null | undefined>>({})
  const idsKey = ids.join(",")

  useEffect(() => {
    const unique = Array.from(new Set(ids.filter(id => id.length > 0)))
    if (unique.length === 0) return

    const seeded: Record<string, EntrySummary | null> = {}
    const toFetch: string[] = []
    for (const id of unique) {
      if (externalCache?.has(id)) {
        seeded[id] = externalCache.get(id) ?? null
      } else {
        toFetch.push(id)
      }
    }
    if (Object.keys(seeded).length > 0) {
      setResolved(prev => ({ ...prev, ...seeded }))
    }
    if (toFetch.length === 0) return

    const controller = new AbortController()
    Promise.all(
      toFetch.map(async id => {
        try {
          const detail = await entries.getEntry(id, controller.signal)
          externalCache?.set(id, detail)
          return [id, detail] as const
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") return null
          externalCache?.set(id, null)
          return [id, null] as const
        }
      }),
    ).then(results => {
      if (controller.signal.aborted) return
      const next: Record<string, EntrySummary | null> = {}
      for (const pair of results) {
        if (pair) next[pair[0]] = pair[1]
      }
      if (Object.keys(next).length > 0) {
        setResolved(prev => ({ ...prev, ...next }))
      }
    }).catch(() => {
      // Ignore abort / network failures cleanly.
    })

    return () => controller.abort()
  }, [entries, idsKey, externalCache])

  return resolved
}

export interface EntryRefFieldEditorProps {
  field: PermittedField
  pointer: string
  present: boolean
  value: unknown
  readOnly: boolean
  errors: FieldErrorMap
  entries: EntriesClient
  entryCache: Map<string, EntrySummary | null>
  reusableTypeKeys: ReadonlySet<string>
  onChange: (update: { present: true, value: unknown } | { present: false }, focusAfter?: FocusTarget) => void
}

export function EntryRefFieldEditor({
  field,
  pointer,
  present,
  value,
  readOnly,
  errors,
  entries,
  entryCache,
  reusableTypeKeys,
  onChange,
}: EntryRefFieldEditorProps) {
  const constraints = getEntryRefConstraints(field)
  const domId = pointerToDomId(pointer)
  const helpId = field.help ? `${domId}--help` : null
  const constraintText = describeFieldConstraints(field)
  const constraintId = constraintText ? `${domId}--constraints` : null
  const errorMessage = errors[pointer]
  const errorId = errorMessage ? `${domId}--error` : null
  const describedBy = [errorId, helpId, constraintId].filter((id): id is string => Boolean(id)).join(" ") || undefined

  const [pickerOpen, setPickerOpen] = useState(false)
  useEffect(() => {
    if (readOnly) setPickerOpen(false)
  }, [readOnly])
  const triggerRef = useRef<HTMLButtonElement>(null)

  const singleId = !constraints.multiple && typeof value === "string" ? value : ""
  const multiIds = constraints.multiple && Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []

  const allIds = useMemo(
    () => (constraints.multiple ? multiIds : (singleId ? [singleId] : [])),
    [constraints.multiple, multiIds, singleId],
  )
  const resolved = useResolvedEntries(entries, allIds, entryCache)

  function restoreTriggerFocus() {
    requestAnimationFrame(() => triggerRef.current?.focus())
  }

  if (!constraints.multiple) {
    const info = singleId ? resolved[singleId] : undefined
    return <div
      id={domId}
      data-field-pointer={pointer}
      tabIndex={-1}
      className={`form-field entry-ref-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
      aria-invalid={errorMessage ? "true" : undefined}
      aria-describedby={describedBy}
    >
      <div className="form-field-header">
        <span className="form-field-title">{field.label}</span>
        <span className="form-field-badges">
          {constraints.reusable_only && <span className="form-badge form-badge-kind">Reusable entry</span>}
          {field.required && <span className="form-badge form-badge-required">Required</span>}
          {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
        </span>
      </div>
      {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}

      <div className="entry-ref-single-box">
        {present && singleId ? (
          <div className="entry-ref-selected-card">
            <div className="entry-ref-selected-main">
              <Link2 aria-hidden="true" />
              <div className="entry-ref-selected-text">
                <strong>
                  <bdi>
                    {info === undefined
                      ? "Loading entry…"
                      : info === null
                        ? "Unavailable or inaccessible entry"
                        : entryDisplayTitle(info)}
                  </bdi>
                </strong>
                <span className="entry-ref-selected-meta">
                  {info && <><code>{info.type_key}</code>{info.slug ? <> · <code><bdi>/{info.slug}</bdi></code></> : ""} · </>}
                  <code>{singleId}</code>
                </span>
              </div>
            </div>
            {!readOnly && (
              <div className="entry-ref-item-actions">
                <button
                  ref={triggerRef}
                  type="button"
                  className="entries-small-btn"
                  onClick={() => setPickerOpen(true)}
                >
                  Change entry
                </button>
                <button
                  type="button"
                  className="entries-small-btn entries-danger-btn"
                  onClick={() => onChange({ present: false }, { kind: "dom-id", domId })}
                >
                  Clear
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="entry-ref-empty-row">
            <span className="form-muted">No entry selected.</span>
            {!readOnly && (
              <button
                ref={triggerRef}
                type="button"
                className="entries-small-btn"
                onClick={() => setPickerOpen(true)}
              >
                <Plus aria-hidden="true" /> Choose entry
              </button>
            )}
          </div>
        )}
      </div>

      {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
      {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}

      {pickerOpen && (
        <EntryRefPickerDialog
          title={`Choose ${field.label}`}
          entries={entries}
          reusableTypeKeys={reusableTypeKeys}
          allowedTypes={constraints.allowed_types ?? []}
          reusableOnly={Boolean(constraints.reusable_only)}
          selectedId={singleId || undefined}
          onSelect={entry => {
            entryCache.set(entry.id, entry)
            setPickerOpen(false)
            onChange({ present: true, value: entry.id })
            restoreTriggerFocus()
          }}
          onCancel={() => {
            setPickerOpen(false)
            restoreTriggerFocus()
          }}
        />
      )}
    </div>
  }

  // Multiple bounded-list Entry references
  const maxItems = constraints.max_items
  const minItems = constraints.min_items ?? 0
  const atMax = maxItems !== undefined && multiIds.length >= maxItems
  const belowMin = multiIds.length < minItems

  return <div
    id={domId}
    data-field-pointer={pointer}
    tabIndex={-1}
    className={`form-field entry-ref-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
    aria-invalid={errorMessage ? "true" : undefined}
    aria-describedby={describedBy}
  >
    <div className="form-field-header">
      <span className="form-field-title">{field.label}</span>
      <span className="form-field-badges">
        <span className={`form-badge ${belowMin ? "form-badge-required" : "form-badge-value"}`}>
          {maxItems !== undefined ? `${multiIds.length} / ${maxItems}` : `${multiIds.length}`}
        </span>
        {constraints.reusable_only && <span className="form-badge form-badge-kind">Reusable only</span>}
        {field.required && <span className="form-badge form-badge-required">Required</span>}
        {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
      </span>
    </div>
    {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}

    {multiIds.length === 0 ? (
      <p className="form-muted">No entries referenced yet.</p>
    ) : (
      <ol className="entry-ref-multi-list" aria-label={field.label}>
        {multiIds.map((id, idx) => {
          const itemPtr = `${pointer}/${idx}`
          const itemDomId = pointerToDomId(itemPtr)
          const itemError = errors[itemPtr]
          const info = resolved[id]
          return <li
            key={`${id}-${idx}`}
            id={itemDomId}
            tabIndex={-1}
            className={`entry-ref-selected-card${itemError ? " form-field-invalid" : ""}`}
          >
            <div className="entry-ref-selected-main">
              <Link2 aria-hidden="true" />
              <div className="entry-ref-selected-text">
                <strong>
                  <bdi>
                    {info === undefined
                      ? "Loading entry…"
                      : info === null
                        ? "Unavailable or inaccessible entry"
                        : entryDisplayTitle(info)}
                  </bdi>
                </strong>
                <span className="entry-ref-selected-meta">
                  {info && <><code>{info.type_key}</code>{info.slug ? <> · <code><bdi>/{info.slug}</bdi></code></> : ""} · </>}
                  <code>{id}</code>
                </span>
                {itemError && <p className="form-field-error" role="alert">{itemError}</p>}
              </div>
            </div>
            {!readOnly && (
              <div className="entry-ref-item-actions">
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === 0}
                  aria-label={`Move reference ${idx + 1} up`}
                  onClick={() => {
                    const next = [...multiIds]
                    const [moved] = next.splice(idx, 1)
                    next.splice(idx - 1, 0, moved!)
                    onChange({ present: true, value: next })
                  }}
                >
                  <ArrowUp aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === multiIds.length - 1}
                  aria-label={`Move reference ${idx + 1} down`}
                  onClick={() => {
                    const next = [...multiIds]
                    const [moved] = next.splice(idx, 1)
                    next.splice(idx + 1, 0, moved!)
                    onChange({ present: true, value: next })
                  }}
                >
                  <ArrowDown aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="composer-icon-btn composer-danger-icon-btn"
                  aria-label={`Remove reference ${idx + 1}`}
                  onClick={() => {
                    const next = [...multiIds]
                    next.splice(idx, 1)
                    if (!field.required && next.length === 0) {
                      onChange({ present: false })
                    } else {
                      onChange({ present: true, value: next })
                    }
                  }}
                >
                  <Trash2 aria-hidden="true" />
                </button>
              </div>
            )}
          </li>
        })}
      </ol>
    )}

    {!readOnly && (
      <div className="entry-ref-add-row">
        <button
          ref={triggerRef}
          type="button"
          className="entries-small-btn"
          disabled={atMax}
          onClick={() => setPickerOpen(true)}
        >
          <Plus aria-hidden="true" /> Add entry
        </button>
        {atMax && <span className="form-field-constraints">Maximum of {maxItems} entries reached.</span>}
      </div>
    )}

    {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
    {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}

    {pickerOpen && (
      <EntryRefPickerDialog
        title={`Add to ${field.label}`}
        entries={entries}
        reusableTypeKeys={reusableTypeKeys}
        allowedTypes={constraints.allowed_types ?? []}
        reusableOnly={Boolean(constraints.reusable_only)}
        onSelect={entry => {
          entryCache.set(entry.id, entry)
          setPickerOpen(false)
          onChange({ present: true, value: [...multiIds, entry.id] })
          restoreTriggerFocus()
        }}
        onCancel={() => {
          setPickerOpen(false)
          restoreTriggerFocus()
        }}
      />
    )}
  </div>
}
