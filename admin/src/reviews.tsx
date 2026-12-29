import { useEffect, useState } from "react"
import { Link } from "react-router"
import { RefreshCw } from "lucide-react"
import { Heading } from "./components"
import type { EntryDetail } from "./entries-api"
import type { Decision, Review, ReviewStatus, Workflow } from "./workflow-api"
import { Feedback, useOperation, useRows } from "./workflow-state"

export function useReviewGate(api: Workflow, entry: EntryDetail) {
  const [gate, setGate] = useState<ReviewStatus>()
  const { busy, error, setError, run } = useOperation()
  useEffect(() => {
    setGate(undefined)
    run(signal => api.status(entry.id, signal), status => {
      if (status.revision_id === entry.draft_revision_id) setGate(status)
      else setError("The draft changed. Refresh entry to check its review status.")
    })
  }, [api, entry, run, setError])
  function submit() {
    run(signal => api.submit(entry, signal), review => {
      setGate({ status: "pending", stage_count: review.stage_count, stage_index: review.stage_index,
        revision_id: review.revision_id, stale_approval: gate?.stale_approval ?? false, change_reason: null })
    })
  }
  return { gate, busy, error, submit, allowed: gate?.status === "approved" || gate?.status === "not_required" }
}

export function ReviewGate({ review, editable, dirty, saving }: {
  review: ReturnType<typeof useReviewGate>, editable: boolean, dirty: boolean, saving: boolean,
}) {
  const { gate, busy, error } = review
  if (gate?.status === "not_required") return null
  return <div className="workflow review-gate">
    <Feedback busy={busy} error={error} />
    {error && <p>Use Refresh entry to check the review policy and current draft.</p>}
    {gate && <>
      <div className="revision-actions">
        <strong>{{
          approved: "Approved", pending: "Pending review", unsubmitted: "Review required",
          changes_requested: "Changes requested",
        }[gate.status]} · Stage {gate.stage_index + 1} of {gate.stage_count}</strong>
        {gate.status === "unsubmitted" && editable &&
          <button className="entries-secondary-btn" disabled={dirty || saving || busy || !!error}
            onClick={review.submit}>Submit for review</button>}
      </div>
      {!review.allowed && <p>Publish requires approval at every stage for this saved revision.</p>}
      {gate.status === "changes_requested" && <>
        {gate.change_reason && <p className="comment-body">{gate.change_reason}</p>}
        <p>Save a new draft before resubmitting.</p>
      </>}
      {gate.status === "unsubmitted" && !editable && <p>An editor must submit this draft.</p>}
      {gate.stale_approval && <p className="workflow-warning">Earlier approvals are stale after edits.</p>}
      {dirty && <p className="workflow-warning">Saving a new draft invalidates any review and approvals. Submit again after saving.</p>}
    </>}
  </div>
}

function RequestCard({ review, principal, busy, decide }: {
  review: Review, principal: string, busy: boolean, decide: (action: Decision, reason?: string) => void,
}) {
  const [reason, setReason] = useState("")
  const self = [review.author_id, review.submitted_by].includes(principal)
  const base = "/entries/" + encodeURIComponent(review.entry_id)
  const tooLong = new TextEncoder().encode(reason).length > 1000
  return <article>
    <div className="revision-actions">
      <strong>Stage {review.stage_index + 1} of {review.stage_count}</strong>
      <span>Entry <code>{review.entry_id}</code></span>
    </div>
    <div className="revision-actions">
      <Link to={base + "/history?revision=" + encodeURIComponent(review.revision_id)}>
        Inspect revision {review.revision_id}
      </Link>
      <Link to={base + "/edit"}>Open draft and discussions</Link>
    </div>
    <label>Reason for changes
      <textarea rows={2} value={reason} onChange={event => setReason(event.target.value)} />
    </label>
    {tooLong && <p role="alert">Shorten the reason to 1000 UTF-8 bytes.</p>}
    {self && <p>Authors and submitters cannot approve their own revisions.</p>}
    <div className="revision-actions">
      <button className="action" disabled={busy || self} onClick={() => decide("approve")}>Approve</button>
      <button className="entries-secondary-btn" disabled={busy || !reason.trim() || tooLong}
        onClick={() => decide("request-changes", reason.trim())}>Request changes</button>
      <button disabled={busy} onClick={() => decide("cancel")}>Cancel</button>
    </div>
  </article>
}

export function Reviews({ api, principal }: { api: Workflow, principal: string }) {
  const list = useRows(api.reviews)
  const [notice, setNotice] = useState("")
  function decide(review: Review, action: Decision, reason?: string) {
    setNotice("")
    list.run(signal => api.decide(review, action, reason, signal), result => {
      setNotice({
        approved: "Review approved. Publication is separate.",
        pending: "Stage approved. Review advanced to the next stage.",
        changes_requested: "Changes requested. A new draft is required.",
        cancelled: "Review cancelled.",
      }[result.status])
      list.refresh()
    })
  }
  return <>
    <Heading>Reviews</Heading>
    <section className="workflow">
      <div className="revision-actions">
        <h2>Assigned to you</h2>
        <button disabled={list.busy} onClick={list.refresh}><RefreshCw />Refresh inbox</button>
      </div>
      <p>Check the exact revision before deciding. Inspecting drafts requires View drafts access.</p>
      {notice && <p role="status">{notice}</p>}
      <Feedback {...list} />
      {list.rows?.length === 0 && <p>No pending reviews for your stages.</p>}
      {list.rows?.map(review => <RequestCard key={review.id} review={review} principal={principal}
        busy={list.busy || !!list.error} decide={(action, reason) => decide(review, action, reason)} />)}
      {list.more && <button disabled={list.busy} onClick={list.append}>Load more</button>}
    </section>
  </>
}
