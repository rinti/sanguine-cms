import { useEffect, useState } from "react"
import { Heading } from "./components"
import type { AuditPage, Workflow } from "./workflow-api"
import { Feedback, useOperation } from "./workflow-state"

export function Audit({ api }: { api: Workflow }) {
  const [filters, setFilters] = useState(new URLSearchParams())
  const [page, setPage] = useState<AuditPage>()
  const { busy, error, setError, run } = useOperation()
  useEffect(() => {
    setPage(undefined)
    run(signal => api.audit(filters, null, signal), setPage)
  }, [api, filters, run])

  function apply(form: HTMLFormElement) {
    const data = new FormData(form)
    const next = new URLSearchParams()
    for (const key of ["entry_id", "actor_id", "action"]) {
      const value = String(data.get(key)).trim()
      if (value) next.set(key, value)
    }
    for (const key of ["from_ms", "to_ms"]) {
      const value = data.get(key)
      if (value) next.set(key, String(Date.parse(value + "Z")))
    }
    const from = Number(next.get("from_ms"))
    const to = Number(next.get("to_ms") ?? Infinity)
    if (from < 0 || to < 0 || Number.isNaN(from) || Number.isNaN(to)) {
      setError("Enter UTC dates from 1970 onwards.")
      return
    }
    if (from > to) {
      setError("The UTC end must be at or after the start.")
      return
    }
    setFilters(next)
  }

  return <>
    <Heading>Audit</Heading>
    <section className="workflow">
      <h2>Activity in this Space</h2>
      <form onSubmit={event => {
        event.preventDefault()
        apply(event.currentTarget)
      }} onReset={() => setFilters(new URLSearchParams())}>
        <div className="workflow-fields">
          <label>Entry ID<input name="entry_id" maxLength={128} /></label>
          <label>Actor ID<input name="actor_id" maxLength={128} /></label>
          <label>Action<input name="action" maxLength={128} placeholder="entry.save" /></label>
          <label>From (UTC)<input type="datetime-local" step="0.001" name="from_ms" /></label>
          <label>To (UTC)<input type="datetime-local" step="0.001" name="to_ms" /></label>
        </div>
        <div className="revision-actions">
          <button type="submit" className="action" disabled={busy}>Apply filters</button>
          <button type="reset" disabled={busy}>Clear filters</button>
        </div>
      </form>
      <Feedback busy={busy} error={error} />
      {page?.items.length === 0 && <p>No visible events match these filters.</p>}
      {page?.items.map(event => <article key={event.event_id}>
        <div className="revision-actions">
          <strong>{event.action}</strong>
          <span className="entry-form-meta-chip">{event.outcome}</span>
          <time>{new Date(event.created_at_ms).toISOString()}</time>
        </div>
        <p>By <bdi>{event.actor.name}</bdi> · <code>{event.actor.principal_id}</code></p>
        <p>{event.target_kind} <code>{event.target_id}</code>
          {event.revision_id && <> · Revision <code>{event.revision_id}</code></>}</p>
      </article>)}
      {page?.next_cursor && <button className="entries-secondary-btn" disabled={busy}
        onClick={() => run(signal => api.audit(filters, page.next_cursor, signal),
          next => setPage({ ...next, items: [...page.items, ...next.items] }))}>Load more</button>}
    </section>
  </>
}
