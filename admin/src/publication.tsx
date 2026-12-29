import { ReviewGate, useReviewGate } from "./reviews"
import { useLayoutEffect, useRef, useState } from "react"
import { Link } from "react-router"
import { History, RefreshCw } from "lucide-react"
import { EntriesError, entryDisplayTitle, type EntriesClient, type EntryDetail } from "./entries-api"
import "./publication.css"

type Decision =
  | { action: "publish" | "withdraw" }
  | { action: "restore", revision: string }

function failureMessage(error: unknown) {
  if (!(error instanceof EntriesError)) {
    return "Could not confirm the result. Check your connection and refresh before retrying."
  }
  switch (error.code) {
    case "review_incomplete":
      return "Review incomplete. Refresh entry to check the required approvals."
    case "published_branch":
      return "Published descendants depend on this path. Withdraw those entries first, then refresh."
    case "entry_referenced":
      return "Another live entry requires this entry. Publish a revision without that reference or withdraw the referring entry first."
    case "unpublished_parent":
      return "Publish the parent entries and check access restrictions on this branch first."
    case "path_taken":
      return "Another entry uses this public path. Save a different slug before publishing."
    case "invalid_entry_ref":
      return `Check the reference at ${error.path}. Publish required targets or choose an available entry.`
    case "field_forbidden":
      return "Restoring would change protected fields. Choose another revision or ask an administrator for access."
    default:
      return error.status === 403
        ? "Permission denied. Refresh to check your current access or ask a Space administrator."
        : error.message
  }
}

export function RevisionDialog({ decision, entry, entries, onCancel, onFailure, onSuccess }: {
  decision: Decision
  entry: EntryDetail
  entries: EntriesClient
  onCancel: () => void
  onFailure: (message: string) => void
  onSuccess: (updated: EntryDetail) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const { action } = decision
  const label = { publish: "Publish", withdraw: "Withdraw", restore: "Restore as draft" }[action]
  const live = entry.published_revision_id
  const draft = entry.draft_revision_id
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => {
      pending.current?.abort()
      node.close()
    }
  }, [])

  async function confirm() {
    if (busy) return
    setBusy(true)
    pending.current = new AbortController()
    const { signal } = pending.current
    try {
      const updated = decision.action === "restore"
        ? await entries.restoreDraft(entry, decision.revision, signal)
        : await entries.changePublication(entry, decision.action, signal)
      if (!signal.aborted) onSuccess(updated)
    } catch (error) {
      if (!signal.aborted) onFailure(failureMessage(error))
    }
  }

  return <dialog ref={dialog} className="entries-dialog" aria-labelledby="decision-label"
    aria-describedby="decision-impact" onCancel={event => {
      event.preventDefault()
      if (!busy) onCancel()
    }}>
    <h2 id="decision-label">{label} · <bdi>{entryDisplayTitle(entry)}</bdi></h2>
    <p id="decision-impact">
      {action === "publish" && <>Make draft revision <code>{draft}</code> live immediately.
        {live && <> This replaces live revision <code>{live}</code>.</>}</>}
      {action === "withdraw" && <>Remove live revision <code>{live}</code> from publication
        {entry.published_path && <> at <code>{entry.published_path}</code></>}.
        Draft <code>{draft}</code> and all history will remain available.</>}
      {decision.action === "restore" && <>Copy the title, slug and writable fields from revision <code>{decision.revision}</code> into
        a new draft. Draft <code>{draft}</code> will remain in history.
        {live ? <> Live revision <code>{live}</code> will stay live.</> : " The entry will stay unpublished."}</>}
    </p>
    <div className="entries-dialog-actions">
      <button className="entries-secondary-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      <button className="action" disabled={busy} onClick={confirm}>
        {busy ? "Applying…" : `Confirm ${action}`}
      </button>
    </div>
  </dialog>
}

export function RevisionPointers({ entry }: { entry: EntryDetail }) {
  return <div className="revision-pointers">
    <div><strong>Draft revision</strong> <code>{entry.draft_revision_id}</code></div>
    <div><strong>Published revision</strong> <code>{entry.published_revision_id ?? "None"}</code></div>
  </div>
}

export function Publication({ entries, entry, permitted, editable, dirty, saving, refresh, updated }: {
  entries: EntriesClient
  entry: EntryDetail
  permitted: boolean
  editable: boolean
  dirty: boolean
  saving: boolean
  refresh: () => void
  updated: (entry: EntryDetail, notice: string) => void
}) {
  const [action, setAction] = useState<"publish" | "withdraw" | null>(null)
  const [error, setError] = useState("")
  const review = useReviewGate(entries.workflow, entry)
  const changed = entry.draft_revision_id !== entry.published_revision_id
  const disabled = !permitted || dirty || saving || !!error || entry.archived_at !== null
  return <section className="publication" aria-label="Publication">
    <RevisionPointers entry={entry} />
    <ReviewGate review={review} editable={editable} dirty={dirty} saving={saving} />
    <div className="revision-actions">
      {changed && <span className="form-dirty-badge dirty">Unpublished changes</span>}
      <span className="entries-muted">Last updated {new Date(entry.created_ms).toLocaleString()} by <code>{entry.author_id}</code></span>
    </div>
    <div className="revision-actions">
      <button className="action" disabled={disabled || !changed || !review.allowed} onClick={() => setAction("publish")}>Publish</button>
      <button className="entries-secondary-btn" disabled={disabled || !entry.published_revision_id}
        onClick={() => setAction("withdraw")}>Withdraw</button>
      <Link to={`/entries/${encodeURIComponent(entry.id)}/history`}><History />History</Link>
      <button disabled={saving || dirty} onClick={refresh}><RefreshCw />Refresh entry</button>
    </div>
    {!permitted && <p>You need Publish permission to publish or withdraw this entry.</p>}
    {dirty && <p>Save your changes before publishing, withdrawing or refreshing.</p>}
    {error && <div role="alert" className="entries-alert">{error}</div>}
    {action && <RevisionDialog decision={{ action }} entry={entry} entries={entries}
      onCancel={() => setAction(null)}
      onFailure={message => {
        setAction(null)
        setError(message)
      }}
      onSuccess={result => {
        setAction(null)
        updated(result, action === "publish"
          ? `Published revision ${result.published_revision_id}.`
          : `Withdrew revision ${entry.published_revision_id}. The draft is unchanged.`)
      }} />}
  </section>
}
