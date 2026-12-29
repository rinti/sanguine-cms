import { useEffect, useMemo, useRef, useState } from "react"
import { FolderTree, LoaderCircle, MoveRight, Plus, X } from "lucide-react"
import {
  EntriesError,
  entryDisplayTitle,
  initialContentForType,
  QUICK_CREATE_TYPES,
  suggestSlug,
  type EntriesClient,
  type EntryDetail,
  type EntrySummary,
  type QuickCreateType,
} from "./entries-api"
import type { Policy } from "./policy"

export interface MoveDestinationCandidate {
  id: string
  title: string
  slug: string
  depth: number
  isRoot: boolean
  isCurrentParent: boolean
  isDescendantOrSelf: boolean
  archived: boolean
  knownChildCount: number | null
}

export function CreateEntryDialog({
  parentTitle,
  parentId,
  authorName,
  entries,
  onCancel,
  onCreated,
}: {
  parentTitle: string
  parentId: string | null
  authorName: string
  entries: EntriesClient
  onCancel: () => void
  onCreated: (created: EntryDetail) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)

  const [typeKey, setTypeKey] = useState<QuickCreateType>("article")
  const [title, setTitle] = useState("")
  const [slug, setSlug] = useState("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    const dialog = dialogRef.current!
    if (!dialog.open) dialog.showModal()
    titleInputRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  function dismiss() {
    if (submitting) return
    if (dialogRef.current?.open) dialogRef.current.close()
    onCancel()
  }

  function handleTitleChange(next: string) {
    setTitle(next)
    if (!slugTouched) {
      setSlug(suggestSlug(next))
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (submitting) return
    const cleanTitle = title.trim()
    const cleanSlug = slug.trim()
    if (!cleanTitle) {
      setError("Enter a title for the new Entry.")
      return
    }
    if (!cleanSlug) {
      setError("Enter a slug for the new Entry.")
      return
    }

    const controller = new AbortController()
    setSubmitting(true)
    setError("")
    try {
      const created = await entries.createEntry({
        ...(parentId ? { parent_id: parentId } : {}),
        type_key: typeKey,
        slug: cleanSlug,
        title: cleanTitle,
        content: initialContentForType(typeKey, cleanTitle, authorName),
      }, controller.signal)
      if (dialogRef.current?.open) dialogRef.current.close()
      onCreated(created)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setError(err instanceof EntriesError ? err.message : "Could not create Entry. Check your input and try again.")
      setSubmitting(false)
    }
  }

  return <dialog
    ref={dialogRef}
    className="entries-dialog"
    aria-labelledby="create-entry-title"
    aria-describedby="create-entry-desc"
    onCancel={event => {
      event.preventDefault()
      dismiss()
    }}
  >
    <div className="entries-dialog-head">
      <h2 id="create-entry-title">New child entry</h2>
      <button type="button" className="entries-icon-btn" aria-label="Close dialog" disabled={submitting} onClick={dismiss}>
        <X />
      </button>
    </div>
    <p id="create-entry-desc" className="entries-dialog-sub">
      Create an Entry under <strong><bdi>{parentTitle}</bdi></strong>.
    </p>
    {error && <div className="entries-alert" role="alert"><p>{error}</p></div>}
    <form onSubmit={handleSubmit} className="entries-dialog-form">
      <label htmlFor="new-entry-type">Content type</label>
      <select
        id="new-entry-type"
        value={typeKey}
        onChange={e => setTypeKey(e.target.value as QuickCreateType)}
        disabled={submitting}
      >
        {QUICK_CREATE_TYPES.map(t => (
          <option key={t.key} value={t.key}>{t.label}</option>
        ))}
      </select>
      <p className="entries-field-hint">
        {QUICK_CREATE_TYPES.find(t => t.key === typeKey)?.description}
      </p>

      <label htmlFor="new-entry-title">Title</label>
      <input
        ref={titleInputRef}
        id="new-entry-title"
        type="text"
        value={title}
        onChange={e => handleTitleChange(e.target.value)}
        placeholder="e.g. Getting started"
        maxLength={256}
        required
        disabled={submitting}
      />

      <label htmlFor="new-entry-slug">Slug</label>
      <input
        id="new-entry-slug"
        type="text"
        value={slug}
        onChange={e => {
          setSlug(e.target.value)
          setSlugTouched(true)
        }}
        placeholder="e.g. getting-started"
        maxLength={128}
        required
        disabled={submitting}
      />
      <p className="entries-field-hint">
        Single URL path segment without slashes, spaces, or dot segments.
      </p>

      <div className="entries-dialog-actions">
        <button type="button" className="entries-secondary-btn" disabled={submitting} onClick={dismiss}>
          Cancel
        </button>
        <button type="submit" className="action" disabled={submitting}>
          {submitting ? <><LoaderCircle className="spin" />Creating…</> : <><Plus />Create entry</>}
        </button>
      </div>
    </form>
  </dialog>
}

export function MoveEntryDialog({
  entry,
  candidates,
  entries,
  policy,
  onCancel,
  onMoved,
  onFailure,
}: {
  entry: EntrySummary
  candidates: MoveDestinationCandidate[]
  entries: EntriesClient
  policy: Policy
  onCancel: () => void
  onMoved: (moved: EntryDetail, oldParentId: string | null, destinationParentId: string) => void
  onFailure: (error: EntriesError) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  const [checking, setChecking] = useState(true)
  const [allowedMap, setAllowedMap] = useState<Record<string, boolean>>({})
  const [selectedDestId, setSelectedDestId] = useState<string>("")
  const [placement, setPlacement] = useState<"start" | "end">("end")
  const [moving, setMoving] = useState(false)
  const [inlineError, setInlineError] = useState("")

  useEffect(() => {
    const dialog = dialogRef.current!
    if (!dialog.open) dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  // Query live policy/can-move for every eligible visible candidate parent.
  useEffect(() => {
    const controller = new AbortController()
    setChecking(true)
    setInlineError("")

    const checkable = candidates.filter(c => !c.isDescendantOrSelf && !c.isCurrentParent && !c.archived)
    Promise.all(
      checkable.map(async candidate => {
        try {
          const ok = await policy.canMove(entry.id, candidate.id, controller.signal)
          return [candidate.id, ok] as const
        } catch {
          return [candidate.id, false] as const
        }
      }),
    ).then(results => {
      if (controller.signal.aborted) return
      const map: Record<string, boolean> = {}
      for (const [id, ok] of results) map[id] = ok
      setAllowedMap(map)
      const firstAllowed = checkable.find(c => map[c.id])
      setSelectedDestId(firstAllowed?.id ?? "")
      setChecking(false)
    }).catch(() => {
      if (controller.signal.aborted) return
      setChecking(false)
      setInlineError("Could not verify destination permissions. Refresh and try again.")
    })

    return () => controller.abort()
  }, [entry.id, candidates, policy])

  const selectedCandidate = useMemo(
    () => candidates.find(c => c.id === selectedDestId) ?? null,
    [candidates, selectedDestId],
  )

  const hasAnyPermitted = useMemo(
    () => candidates.some(c => !c.isDescendantOrSelf && !c.isCurrentParent && !c.archived && allowedMap[c.id]),
    [candidates, allowedMap],
  )

  function dismiss() {
    if (moving) return
    if (dialogRef.current?.open) dialogRef.current.close()
    onCancel()
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (moving || !selectedDestId || !selectedCandidate) return
    const controller = new AbortController()
    setMoving(true)
    setInlineError("")

    const position = placement === "start"
      ? 0
      : (selectedCandidate.knownChildCount ?? 0)

    try {
      const moved = await entries.moveEntry(entry.id, {
        expected_version: entry.version,
        destination_parent_id: selectedDestId,
        position,
      }, controller.signal)
      if (dialogRef.current?.open) dialogRef.current.close()
      onMoved(moved, entry.parent_id, selectedDestId)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (err instanceof EntriesError) {
        if (err.status === 409 || err.status === 403 || err.status === 404) {
          if (dialogRef.current?.open) dialogRef.current.close()
          onFailure(err)
          return
        }
        setInlineError(err.message)
      } else {
        setInlineError("Could not move Entry. Refresh and try again.")
      }
      setMoving(false)
    }
  }

  function reasonLabel(c: MoveDestinationCandidate): string | null {
    if (c.isDescendantOrSelf) return "Current branch"
    if (c.isCurrentParent) return "Current parent"
    if (c.archived) return "Archived"
    if (!allowedMap[c.id]) return "Not permitted"
    return null
  }

  return <dialog
    ref={dialogRef}
    className="entries-dialog entries-dialog-wide"
    aria-labelledby="move-entry-title"
    aria-describedby="move-entry-desc"
    onCancel={event => {
      event.preventDefault()
      dismiss()
    }}
  >
    <div className="entries-dialog-head">
      <h2 id="move-entry-title">Move entry</h2>
      <button type="button" className="entries-icon-btn" aria-label="Close dialog" disabled={moving} onClick={dismiss}>
        <X />
      </button>
    </div>
    <p id="move-entry-desc" className="entries-dialog-sub">
      Choose a permitted destination parent for <strong><bdi>{entryDisplayTitle(entry)}</bdi></strong>{" "}
      (<code><bdi>/{entry.slug}</bdi></code>).
    </p>
    {inlineError && <div className="entries-alert" role="alert"><p>{inlineError}</p></div>}

    {checking ? (
      <div className="entries-dialog-loading" role="status">
        <LoaderCircle className="spin" /> Checking permitted destination parents…
      </div>
    ) : (
      <form onSubmit={handleSubmit} className="entries-dialog-form">
        <fieldset className="entries-dest-fieldset">
          <legend>Destination parent</legend>
          {candidates.length === 0 ? (
            <p className="entries-muted">No destination parents are currently loaded in the tree.</p>
          ) : (
            <ul className="entries-dest-list" aria-label="Destination parents">
              {candidates.map(c => {
                const reason = reasonLabel(c)
                const disabled = reason !== null || moving
                const inputId = `move-dest-${c.id}`
                return <li key={c.id} className={disabled ? "entries-dest-item disabled" : "entries-dest-item"}>
                  <label
                    htmlFor={inputId}
                    className="entries-dest-label"
                    style={{ paddingLeft: `${0.5 + c.depth * 1.1}rem` }}
                  >
                    <input
                      id={inputId}
                      type="radio"
                      name="destination_parent_id"
                      value={c.id}
                      checked={selectedDestId === c.id}
                      disabled={disabled}
                      onChange={() => setSelectedDestId(c.id)}
                    />
                    <FolderTree aria-hidden="true" />
                    <span className="entries-dest-name"><bdi>{c.title}</bdi></span>
                    {!c.isRoot && c.slug && <code className="entries-dest-slug"><bdi>/{c.slug}</bdi></code>}
                    {reason && <span className="entries-dest-reason">{reason}</span>}
                  </label>
                </li>
              })}
            </ul>
          )}
          {!hasAnyPermitted && candidates.length > 0 && (
            <p className="entries-field-hint">
              No other loaded Entry permits moving here (requires Move and Create permissions on the destination). Expand another branch in the tree if needed.
            </p>
          )}
        </fieldset>

        {selectedCandidate && (
          <div className="entries-placement-row">
            <label htmlFor="move-entry-placement">Position in destination</label>
            <select
              id="move-entry-placement"
              value={placement}
              onChange={e => setPlacement(e.target.value as "start" | "end")}
              disabled={moving}
            >
              <option value="end">End of destination children</option>
              <option value="start">Beginning (first child)</option>
            </select>
          </div>
        )}

        <div className="entries-dialog-actions">
          <button ref={cancelRef} type="button" className="entries-secondary-btn" disabled={moving} onClick={dismiss}>
            Cancel
          </button>
          <button type="submit" className="action" disabled={moving || !selectedDestId}>
            {moving ? <><LoaderCircle className="spin" />Moving…</> : <><MoveRight />Confirm move</>}
          </button>
        </div>
      </form>
    )}
  </dialog>
}

export function ArchiveEntryDialog({
  entry,
  busy,
  onCancel,
  onConfirm,
}: {
  entry: EntrySummary
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current!
    if (!dialog.open) dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  function dismiss() {
    if (busy) return
    if (dialogRef.current?.open) dialogRef.current.close()
    onCancel()
  }

  return <dialog
    ref={dialogRef}
    className="entries-dialog"
    aria-labelledby="archive-entry-title"
    aria-describedby="archive-entry-desc"
    onCancel={event => {
      event.preventDefault()
      dismiss()
    }}
  >
    <h2 id="archive-entry-title">Archive entry</h2>
    <p id="archive-entry-desc">
      Archive “<bdi>{entryDisplayTitle(entry)}</bdi>” (<code><bdi>/{entry.slug}</bdi></code>)?
      Archived entries are hidden from active listings. Entries must have no active children, must not be published, and must not be actively referenced.
    </p>
    <div className="entries-dialog-actions">
      <button ref={cancelRef} type="button" className="entries-secondary-btn" disabled={busy} onClick={dismiss}>
        Cancel
      </button>
      <button type="button" className="action" disabled={busy} onClick={onConfirm}>
        {busy ? <><LoaderCircle className="spin" />Archiving…</> : "Confirm archive"}
      </button>
    </div>
  </dialog>
}
