import { useEffect, useRef, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router"
import { ArrowLeft, RefreshCw } from "lucide-react"
import { Heading } from "./components"
import {
  EntriesError, entryDisplayTitle, type EntriesClient, type EntryDetail,
  type RevisionDetail, type RevisionDiff, type RevisionPage,
} from "./entries-api"
import type { Policy } from "./policy"
import { RevisionDialog, RevisionPointers } from "./publication"

function FieldValue({ value }: { value: unknown }) {
  return <pre>{value === null ? "Unset" : JSON.stringify(value, null, 2)}</pre>
}

function Comparison({ diff }: { diff: RevisionDiff }) {
  const count = diff.added.length + diff.removed.length + diff.moved.length + diff.modified.length
  return <>
    <h2>Revision comparison</h2>
    <p>From <code>{diff.from}</code> to <code>{diff.to}</code></p>
    {!count && <p>No visible changes between these revisions.</p>}
    {diff.moved.map(move => <div key={move.part_id} className="revision-change moved">
      <strong>Moved Part <code>{move.part_id}</code></strong>
      <div className="revision-pointers">
        <div>From <code>{move.old_container}</code> · position {move.old_index + 1}</div>
        <div>To <code>{move.new_container}</code> · position {move.new_index + 1}</div>
      </div>
    </div>)}
    {(["added", "removed"] as const).map(group => diff[group].map(part =>
      <div key={part.part_id} className={`revision-change ${group}`}>
        <strong>{group === "added" ? "Added" : "Removed"} Part <code>{part.part_id}</code></strong>
        <div>{part.kind} in <code>{part.container}</code> · position {part.index + 1}</div>
      </div>))}
    {diff.modified.map(change => <div key={change.path} className="revision-change">
      <strong>{change.part_id ? <>Edited Part <code>{change.part_id}</code></> : "Edited field"}</strong>
      <div><code>{change.path}</code></div>
      <div className="revision-pointers">
        <div className="removed">Before<FieldValue value={change.before} /></div>
        <div className="added">After<FieldValue value={change.after} /></div>
      </div>
    </div>)}
  </>
}

type Inspection = { revision: string } | { from: string, to: string }

function RevisionInspector({ entries, id, selection, close }: {
  entries: EntriesClient
  id: string
  selection: Inspection
  close: () => void
}) {
  const panel = useRef<HTMLElement>(null)
  const [result, setResult] = useState<RevisionDetail | RevisionDiff>()
  const [failed, setFailed] = useState("")
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    panel.current?.focus()
    const controller = new AbortController()
    const { signal } = controller
    setResult(undefined)
    setFailed("")
    const request = "revision" in selection
      ? entries.getRevision(id, selection.revision, signal)
      : entries.compareRevisions(id, selection.from, selection.to, signal)
    request.then(data => {
      if (!signal.aborted) setResult(data)
    }).catch(error => {
      if (!signal.aborted) setFailed(error instanceof EntriesError ? error.message : "Could not load revisions.")
    })
    return () => controller.abort()
  }, [entries, id, selection, retry])

  return <section className="revision-panel" ref={panel} tabIndex={-1} aria-label="Revision inspection">
    <div className="revision-actions"><button onClick={close}>Close inspection</button></div>
    {failed ? <div role="alert" className="entries-alert">{failed}
      <button onClick={() => setRetry(n => n + 1)}>Retry</button>
    </div> : !result ? <p role="status">Loading revision data…</p>
      : "modified" in result ? <Comparison diff={result} /> : <>
        <h2><bdi>{result.title}</bdi></h2>
        <p>Revision <code>{result.revision_id}</code> · {result.type_key} v{result.schema_version}</p>
        <p>Slug <code>{result.slug || "/"}</code></p>
        <FieldValue value={result.content} />
      </>}
  </section>
}

interface HistoryProps {
  principal: string
  entries: EntriesClient
  policy: Policy
}

export function RevisionHistory(props: HistoryProps) {
  const { id } = useParams()
  return <HistoryPage {...props} key={id} id={id!} />
}

function HistoryPage({ principal, entries, policy, id }: HistoryProps & { id: string }) {
  const [cursors, setCursors] = useState<string[]>([])
  const [reload, setReload] = useState(0)
  const [data, setData] = useState<{ entry: EntryDetail, page: RevisionPage, editable: boolean }>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [params] = useSearchParams()
  const [selection, setSelection] = useState<Inspection | undefined>(() => {
    const revision = params.get("revision")
    return revision && /^[A-Za-z0-9_-]{1,128}$/.test(revision) ? { revision } : undefined
  })
  const [restore, setRestore] = useState("")
  const [rejection, setRejection] = useState("")
  const alert = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const listHeading = useRef<HTMLHeadingElement>(null)
  const paging = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setData(undefined)
    setError("")
    setRejection("")
    Promise.all([
      entries.getEntry(id, signal),
      entries.listRevisions(id, cursors.at(-1), signal),
      policy.capabilities({ kind: "entry", id }, principal, signal),
    ]).then(([entry, page, caps]) => {
      if (signal.aborted) return
      setData({ entry, page, editable: caps.can_edit && entry.archived_at === null })
      setTo(previous => previous || entry.draft_revision_id)
      setFrom(previous => previous || (entry.published_revision_id && entry.published_revision_id !== entry.draft_revision_id
        ? entry.published_revision_id
        : page.items.find(item => !item.is_draft)?.revision_id ?? ""))
    }).catch(error => {
      if (!signal.aborted) setError(error instanceof EntriesError ? error.message : "Could not load history. Check access and connection.")
    })
    return () => controller.abort()
  }, [principal, entries, policy, id, cursors, reload])

  useEffect(() => {
    if (rejection || notice) alert.current?.focus()
  }, [rejection, notice])

  useEffect(() => {
    if (data && paging.current) {
      listHeading.current?.focus()
      paging.current = false
    }
  }, [data])

  function changePage(nextCursors: string[]) {
    paging.current = true
    setSelection(undefined)
    setNotice("")
    setCursors(nextCursors)
  }

  function refresh() {
    setNotice("")
    setReload(n => n + 1)
  }

  function inspect(button: HTMLButtonElement, next: Inspection) {
    opener.current = button
    setSelection(next)
  }

  const next = data?.page.next_cursor
  return <div className="entry-form-page">
    <div className="entry-form-top-row">
      <Heading>Revision history</Heading>
      <Link to={`/entries/${encodeURIComponent(id)}/edit`} className="entries-secondary-btn"><ArrowLeft />Edit draft</Link>
    </div>
    {notice && <div className="entries-notice entry-form-banner" role="status" ref={alert} tabIndex={-1}>{notice}</div>}
    {error ? <div className="entries-alert entry-form-banner" role="alert">
      {error}<button onClick={refresh}>Retry</button><Link to="/entries">Back to Content</Link>
    </div> : !data ? <p role="status">Loading history…</p> : <>
      <section className="revision-panel" aria-label="Current revisions">
        <h2><bdi>{entryDisplayTitle(data.entry)}</bdi> · Version {data.entry.version}</h2>
        <RevisionPointers entry={data.entry} />
        {!data.editable && <p>{data.entry.archived_at !== null
          ? "Archived entries cannot be restored." : "You need edit permission to restore a draft."}</p>}
        {rejection && <div className="entries-alert" role="alert" ref={alert} tabIndex={-1}>{rejection}</div>}
        <div className="revision-actions">
          <button onClick={refresh}><RefreshCw />Refresh history</button>
        </div>
      </section>
      {selection && <RevisionInspector entries={entries} id={id} selection={selection} close={() => {
        setSelection(undefined)
        if (opener.current?.isConnected) opener.current.focus()
        else listHeading.current?.focus()
      }} />}
      <section className="revision-panel" aria-label="Saved revisions">
        <h2 ref={listHeading} tabIndex={-1}>Saved revisions</h2>
        <p>Choose two revisions to compare. Selections carry across pages.</p>
        <div className="revision-actions">
          <span>From <code>{from || "Choose a revision"}</code></span>
          <span>To <code>{to}</code></span>
          <button className="action" disabled={!from || from === to}
            onClick={event => inspect(event.currentTarget, { from, to })}>Compare</button>
        </div>
        {!data.page.items.length && <p>No revisions on this page. Refresh history or check newer revisions.</p>}
        <ol className="revision-list">
          {data.page.items.map(item => {
            const rid = item.revision_id
            return <li key={rid}>
              <div>
                <div className="revision-actions">
                  <code>{rid}</code>
                  {item.is_draft && <span className="entry-badge entry-badge-draft">Draft</span>}
                  {item.is_published && <span className="entry-badge entry-badge-live">Live</span>}
                </div>
                <p>{new Date(item.created_at).toLocaleString()} · Schema v{item.schema_version}</p>
                <p>By <code>{item.created_by}</code></p>
                {item.restored_from_revision_id && <p>Restored from <code>{item.restored_from_revision_id}</code></p>}
              </div>
              <div className="revision-actions">
                {(["From", "To"] as const).map(side => <label key={side}>
                  <input type="radio" name={side} aria-label={`${side} ${rid}`}
                    checked={(side === "From" ? from : to) === rid}
                    onChange={() => {
                      setSelection(undefined)
                      if (side === "From") setFrom(rid)
                      else setTo(rid)
                    }} />
                  {side}
                </label>)}
                <button className="entries-small-btn" onClick={event => inspect(event.currentTarget, { revision: rid })}>Inspect</button>
                <button className="entries-small-btn" disabled={!data.editable || item.is_draft || !!rejection}
                  onClick={() => setRestore(rid)}>Restore as draft</button>
              </div>
            </li>
          })}
        </ol>
        <div className="revision-actions">
          <button disabled={!cursors.length} onClick={() => changePage(cursors.slice(0, -1))}>Newer revisions</button>
          <span>Page {cursors.length + 1}</span>
          <button disabled={!next} onClick={() => next && changePage([...cursors, next])}>Older revisions</button>
        </div>
      </section>
      {restore && <RevisionDialog entries={entries} entry={data.entry} decision={{ action: "restore", revision: restore }}
        onCancel={() => setRestore("")}
        onFailure={message => {
          setRestore("")
          setNotice("")
          setRejection(message)
        }}
        onSuccess={result => {
          setNotice(`Restored ${restore} as new draft ${result.draft_revision_id}. Publication is unchanged.`)
          setRestore("")
          setSelection(undefined)
          setFrom(restore)
          setTo(result.draft_revision_id)
          setCursors([])
        }} />}
    </>}
  </div>
}
