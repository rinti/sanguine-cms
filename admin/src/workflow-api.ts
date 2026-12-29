import type { EntryDetail } from "./entries-api"

export interface Review {
  id: string
  entry_id: string
  revision_id: string
  author_id: string
  submitted_by: string
  stage_index: number
  stage_count: number
  version: number
  status: "pending" | "approved" | "changes_requested" | "cancelled"
}

export type Decision = "approve" | "request-changes" | "cancel"

export interface ReviewStatus {
  revision_id: string
  status: "not_required" | "unsubmitted" | "pending" | "approved" | "changes_requested"
  stage_count: number
  stage_index: number
  stale_approval: boolean
  change_reason: string | null
}

export interface Thread {
  id: string
  revision_id: string
  part_id: string | null
  field_path: string | null
  anchor_state: "current" | "moved" | "outdated"
  status: "open" | "resolved"
  created_by: string
  version: number
  comments: { id: string, author_id: string, created_at_ms: number, body: string }[]
  has_more_comments: boolean
}

export interface Schedule {
  id: string
  action: "publish" | "expire"
  target_revision_id: string
  run_at_ms: number
  status: "pending" | "executed" | "skipped" | "cancelled" | "failed"
  reason: string | null
}

export interface AuditPage {
  items: {
    event_id: string
    action: string
    actor: { principal_id: string, name: string }
    outcome: string
    target_kind: string
    target_id: string
    created_at_ms: number
    revision_id: string | null
  }[]
  next_cursor: string | null
}

type Request = <T>(path: string, signal: AbortSignal, method?: "GET" | "POST" | "DELETE", body?: object) => Promise<T>
const path = (id: string) => "entries/" + encodeURIComponent(id)
export const pageSize = 10

export function workflowClient(request: Request) {
  return {
    actions: (signal: AbortSignal) => request<string[]>("policy/editorial-actions", signal),
    reviews: (offset: number, signal: AbortSignal) =>
      request<Review[]>(`reviews?limit=${pageSize}&offset=${offset}`, signal),
    status: (id: string, signal: AbortSignal) => request<ReviewStatus>(path(id) + "/reviews", signal),
    submit: (entry: EntryDetail, signal: AbortSignal) =>
      request<Review>(path(entry.id) + "/reviews", signal, "POST", {
        revision_id: entry.draft_revision_id, expected_version: entry.version,
      }),
    decide: (review: Review, action: Decision, reason: string | undefined, signal: AbortSignal) =>
      request<Review>(`reviews/${encodeURIComponent(review.id)}/${action}`, signal, "POST", {
        stage_index: review.stage_index, expected_version: review.version, reason,
      }),
    threads: (id: string, offset: number, signal: AbortSignal, commentOffset = 0, limit = pageSize) =>
      request<Thread[]>(`${path(id)}/discussions?limit=${limit}&offset=${offset}&comment_offset=${commentOffset}`, signal),
    open: (entry: EntryDetail, part: string, body: string, signal: AbortSignal) =>
      request<Thread>(path(entry.id) + "/discussions", signal, "POST", {
        revision_id: entry.draft_revision_id, part_id: part || undefined, body,
      }),
    comment: (id: string, thread: Thread, action: "replies" | "resolve" | "reopen", body: string, signal: AbortSignal) =>
      request<Thread>(`${path(id)}/discussions/${encodeURIComponent(thread.id)}/${action}`, signal, "POST",
        action === "replies" ? { body } : { expected_version: thread.version }),
    schedules: (id: string, offset: number, signal: AbortSignal) =>
      request<Schedule[]>(`${path(id)}/schedules?limit=${pageSize}&offset=${offset}`, signal),
    schedule: (entry: EntryDetail, publish: number | undefined, expire: number | undefined, signal: AbortSignal) =>
      request<Schedule[]>(path(entry.id) + "/schedules", signal, "POST", {
        expected_version: entry.version, publish_at_ms: publish, expire_at_ms: expire,
      }),
    cancel: (id: string, schedule: string, signal: AbortSignal) =>
      request<Schedule>(`${path(id)}/schedules/${encodeURIComponent(schedule)}`, signal, "DELETE"),
    audit: (filters: URLSearchParams, cursor: string | null, signal: AbortSignal) => {
      const query = new URLSearchParams(filters)
      query.set("limit", String(pageSize))
      if (cursor) query.set("cursor", cursor)
      return request<AuditPage>("audit?" + query, signal)
    },
  }
}

export type Workflow = ReturnType<typeof workflowClient>
