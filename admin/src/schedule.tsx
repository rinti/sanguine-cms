import { useCallback, useState } from "react"
import { RefreshCw } from "lucide-react"
import type { EntryDetail } from "./entries-api"
import type { Workflow } from "./workflow-api"
import { Feedback, useRows } from "./workflow-state"

function localTime(value: string) {
  if (!value) return undefined
  const date = new Date(value)
  // Reject spring-forward gaps instead of silently shifting the requested hour.
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  if (!Number.isFinite(date.getTime()) || !local.toISOString().startsWith(value)) return NaN
  return date.getTime()
}

function Instant({ ms }: { ms: number }) {
  const date = new Date(ms)
  return <time dateTime={date.toISOString()}>
    {date.toLocaleString(undefined, { timeZoneName: "shortOffset" })} · UTC {date.toISOString()}
  </time>
}

export function SchedulePanel({ api, entry, permitted, dirty }: {
  api: Workflow, entry: EntryDetail, permitted: boolean, dirty: boolean,
}) {
  const load = useCallback((offset: number, signal: AbortSignal) =>
    api.schedules(entry.id, offset, signal), [api, entry.id])
  const list = useRows(load)
  const [publish, setPublish] = useState("")
  const [expire, setExpire] = useState("")
  const [confirmation, setConfirmation] = useState<{ start?: number, end?: number }>()
  const [notice, setNotice] = useState("")
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const start = localTime(publish)
  const end = localTime(expire)
  const invalid = [start, end].some(ms => ms !== undefined && (!Number.isFinite(ms) || ms <= Date.now() || ms > 9223372036854))
  const reversed = start !== undefined && end !== undefined && end <= start
  const disabled = list.busy || !!list.error
  const canCreate = permitted && entry.archived_at === null

  function confirm() {
    if (!confirmation) return
    setNotice("")
    setConfirmation(undefined)
    list.run(signal => api.schedule(entry, confirmation.start, confirmation.end, signal), () => {
      setPublish("")
      setExpire("")
      setNotice("Schedule saved. Publication and expiry run through the worker.")
      list.refresh()
    })
  }

  return <div className="workflow">
    <div className="revision-actions">
      <strong>Local time zone · {zone}</strong>
      <button disabled={list.busy} onClick={() => {
        setConfirmation(undefined)
        list.refresh()
      }}><RefreshCw />Refresh schedules</button>
    </div>
    {!permitted && <p>Publish permission is required to create or cancel schedules.</p>}
    {canCreate && <>
      <p>Choose either time or both. The worker checks approvals and permissions at release.</p>
      {dirty && <p className="workflow-warning">Save your changes before scheduling.</p>}
      <div className="workflow-fields">
        <label>Publish at (local)<input type="datetime-local" value={publish} disabled={!!confirmation || list.busy}
          onChange={event => setPublish(event.target.value)} /></label>
        <label>Expire at (local)<input type="datetime-local" value={expire} disabled={!!confirmation || list.busy}
          onChange={event => setExpire(event.target.value)} /></label>
      </div>
      {invalid ? <p role="alert">Choose valid future local times within the supported range.</p>
        : reversed ? <p role="alert">Expiry must follow publication.</p>
        : (publish || expire) && <div className="workflow-note">
          {confirmation && <strong>Confirm these times in {zone} and UTC</strong>}
          {start !== undefined && <p>Publish revision <code>{entry.draft_revision_id}</code> · <Instant ms={start} /></p>}
          {end !== undefined && <p>Expire {start === undefined ? "the pending publication or current live instance" : "this publication"} · <Instant ms={end} /></p>}
        </div>}
      <div className="revision-actions">
        {confirmation ? <>
          <button className="action" disabled={disabled || dirty || invalid} onClick={confirm}>Confirm schedule</button>
          <button onClick={() => setConfirmation(undefined)}>Edit times</button>
        </> : <button className="entries-secondary-btn" disabled={disabled || dirty || invalid || reversed || (!publish && !expire)}
          onClick={() => setConfirmation({ start, end })}>Review schedule</button>}
      </div>
    </>}
    {notice && <p role="status">{notice}</p>}
    <Feedback {...list} />
    {list.error && <p>Check for a pending action or missing expiry target. Refresh schedules and the Entry before retrying.</p>}
    {list.rows?.length === 0 && <p>No schedules yet.</p>}
    {list.rows?.map(item => <article key={item.id}>
      <div className="revision-actions">
        <strong>{item.action === "publish" ? "Publish" : "Expire"}</strong>
        <span className="entry-form-meta-chip">{item.status}</span>
        {item.reason && <span>{item.reason}</span>}
      </div>
      <Instant ms={item.run_at_ms} />
      <p>Revision <code>{item.target_revision_id}</code></p>
      {item.status === "pending" && permitted &&
        <button disabled={disabled || !!confirmation} onClick={() => {
          setNotice("")
          list.run(signal => api.cancel(entry.id, item.id, signal), result => {
            setNotice(`Schedule is ${result.status}. Paired schedules are separate.`)
            list.refresh()
          })
        }}>Cancel {item.action === "publish" ? "publication" : "expiry"}</button>}
    </article>)}
    {list.more && <button disabled={disabled} onClick={list.append}>Load more schedules</button>}
  </div>
}
