import { useCallback, useMemo, useState } from "react"
import { Link } from "react-router"
import { RefreshCw } from "lucide-react"
import { walkParts } from "./composer-state"
import type { EntryDetail } from "./entries-api"
import type { PermittedField } from "./schemas-api"
import type { Thread, Workflow } from "./workflow-api"
import { Feedback, useRows } from "./workflow-state"

function CommentBox({ label, button, disabled, send }: {
  label: string, button: string, disabled: boolean, send: (text: string, clear: () => void) => void,
}) {
  const [text, setText] = useState("")
  const tooLong = new TextEncoder().encode(text).length > 4000
  return <>
    <label>{label}
      <textarea rows={2} value={text} disabled={disabled} onChange={event => setText(event.target.value)} />
    </label>
    {tooLong && <p role="alert">Shorten the comment to 4000 UTF-8 bytes.</p>}
    <div><button className="entries-secondary-btn" disabled={disabled || tooLong || !text.trim()}
      onClick={() => send(text, () => setText(""))}>{button}</button></div>
  </>
}

export function Discussions({ api, entry, fields, principal, moderate }: {
  api: Workflow, entry: EntryDetail, fields: PermittedField[], principal: string, moderate: boolean,
}) {
  const [part, setPart] = useState("")
  const load = useCallback((offset: number, signal: AbortSignal) =>
    api.threads(entry.id, offset, signal), [api, entry.id])
  const list = useRows(load)
  const disabled = list.busy || !!list.error
  const parts = useMemo(() => {
    const options: { id: string, label: string }[] = []
    walkParts(fields, entry.content, (item, kind) => {
      options.push({ id: item.id, label: kind?.label ?? item.kind })
    })
    return options
  }, [fields, entry.content])

  function replace(updated: Thread) {
    list.setRows(rows => rows?.map(row => row.id === updated.id ? updated : row))
  }
  function older(thread: Thread, index: number) {
    list.run(signal => api.threads(entry.id, index, signal, thread.comments.length, 1), ([previous]) => {
      if (previous?.id !== thread.id || previous.version !== thread.version) {
        list.setError("Discussion changed. Refresh discussions before loading older comments.")
        return
      }
      replace({ ...previous, comments: [...previous.comments, ...thread.comments] })
    })
  }
  return <div className="workflow">
    <div className="revision-actions">
      <strong>Saved revision <code>{entry.draft_revision_id}</code></strong>
      <button disabled={list.busy} onClick={list.refresh}><RefreshCw />Refresh discussions</button>
    </div>
    <p>Feedback is visible to draft readers. Save edits before discussing new Parts.</p>
    <label>Anchor
      <select value={part} onChange={event => setPart(event.target.value)}>
        <option value="">Whole revision</option>
        {parts.map(({ id, label }) => <option key={id} value={id}>{label} · Part {id}</option>)}
      </select>
    </label>
    <CommentBox label="New comment" button="Open thread" disabled={disabled}
      send={(body, clear) => list.run(signal => api.open(entry, part, body, signal), () => {
        clear()
        setPart("")
        list.refresh()
      })} />
    <Feedback {...list} />
    {list.rows?.length === 0 && <p>No discussions yet.</p>}
    {list.rows?.map((thread, index) => {
      const open = thread.status === "open"
      const action = open ? "resolve" : "reopen"
      return <article key={thread.id}>
        <div className="revision-actions">
          <strong>{open ? "Open" : "Resolved"}</strong>
          {thread.anchor_state !== "current" && <span className="form-dirty-badge dirty">{thread.anchor_state}</span>}
          <span>{thread.part_id ? "Part " + thread.part_id : thread.field_path ? "Field" : "Whole revision"}
            {thread.field_path && <code> {thread.field_path}</code>}</span>
        </div>
        <Link to={`/entries/${encodeURIComponent(entry.id)}/history?revision=${encodeURIComponent(thread.revision_id)}`}>
          Revision {thread.revision_id}
        </Link>
        {thread.has_more_comments && <button disabled={disabled} onClick={() => older(thread, index)}>Older comments</button>}
        {thread.comments.map(comment => <div key={comment.id} className="workflow-note">
          <code>{comment.author_id}</code> · <time>{new Date(comment.created_at_ms).toLocaleString()}</time>
          <p className="comment-body">{comment.body}</p>
        </div>)}
        {open && <CommentBox label="Reply text" button="Reply" disabled={disabled}
          send={(body, clear) => list.run(signal => api.comment(entry.id, thread, "replies", body, signal),
            updated => {
              clear()
              replace(updated)
            })} />}
        {moderate || principal === thread.created_by
          ? <button disabled={disabled} onClick={() =>
            list.run(signal => api.comment(entry.id, thread, action, "", signal), replace)}>
            {open ? "Resolve" : "Reopen"}
          </button>
          : <p>Only the creator, reviewers and administrators can change thread status.</p>}
      </article>
    })}
    {list.more && <button disabled={disabled} onClick={list.append}>Load more discussions</button>}
  </div>
}
