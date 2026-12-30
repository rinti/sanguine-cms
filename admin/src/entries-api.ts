import { workflowClient } from "./workflow-api"
import { managementRequest } from "./api"

export type EntryStatus = "Draft" | "Live" | "Live + Draft" | "Archived"

export interface EntryBreadcrumb {
  id: string
  slug: string
  title: string
  type_key: string
}

export interface EntrySummary {
  id: string
  space_id: string
  parent_id: string | null
  position: number
  slug: string
  title: string
  locale: string
  type_key: string
  schema_version: number
  version: number
  draft_revision_id: string
  published_revision_id: string | null
  published_path: string | null
  archived_at: number | null
  restricted: boolean
}

export interface EntryPage {
  parent_id: string | null
  items: EntrySummary[]
  limit: number
  offset: number
  has_more: boolean
}

export interface EntryDetail extends EntrySummary {
  author_id: string
  created_ms: number
  breadcrumbs: EntryBreadcrumb[]
  content: Record<string, unknown>
}

export type ActiveLease = {
  active: true
  holder_name: string
  acquired_at_ms: number
  expires_at_ms: number
} & ({ held_by_me: true, lease_generation: string } | { held_by_me: false, lease_generation: null })

export type LeaseStatus = ActiveLease | { active: false, held_by_me: false, lease_generation: null }

export interface Revision {
  revision_id: string
  created_at: number
  created_by: string
  schema_version: number
  restored_from_revision_id: string | null
  is_draft: boolean
  is_published: boolean
}

export interface RevisionDetail extends Revision {
  entry_id: string
  type_key: string
  slug: string
  title: string
  content: Record<string, unknown>
}

export interface RevisionPage {
  items: Revision[]
  limit: number
  next_cursor: string | null
}

interface PartPosition {
  part_id: string
  kind: string
  container: string
  index: number
}

export interface RevisionDiff {
  from: string
  to: string
  added: PartPosition[]
  removed: PartPosition[]
  moved: {
    part_id: string
    old_container: string
    old_index: number
    new_container: string
    new_index: number
  }[]
  modified: { path: string, part_id?: string, before: unknown, after: unknown }[]
}

export interface CreateEntryPayload {
  parent_id?: string | null
  type_key: string
  slug: string
  title: string
  content: Record<string, unknown>
  position?: number
  schema_version?: number
  locale?: string
}

export interface SaveDraftPayload {
  expected_version: number
  content: Record<string, unknown>
  title?: string
  slug?: string
  schema_version?: number
}

export interface PreviewDestination {
  audience: string
  handoff_url: string
}

export interface PreviewGrant {
  grant_id: string
  secret: string
  audience: string
  expires_at_ms: number
}

type PreviewSource = { revision_id: string } | { candidate: {
  base_revision_id: string
  expected_version: number
  title: string
  slug: string
  content: Record<string, unknown>
} }

export interface MoveEntryPayload {
  expected_version: number
  destination_parent_id: string
  position: number
}

export function suggestSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
  if (slug === "." || slug === "..") return ""
  return slug
}

export function entryStatus(
  entry: Pick<EntrySummary, "archived_at" | "draft_revision_id" | "published_revision_id">,
): EntryStatus {
  if (entry.archived_at !== null) return "Archived"
  if (entry.published_revision_id === null) return "Draft"
  if (entry.published_revision_id === entry.draft_revision_id) return "Live"
  return "Live + Draft"
}

export function entryDisplayTitle(entry: Pick<EntrySummary, "title" | "slug">): string {
  if (entry.title.trim().length > 0) return entry.title
  if (entry.slug.trim().length > 0) return entry.slug
  return "Untitled entry"
}

export class EntriesError extends Error {
  status: number
  code: string
  path: string

  constructor(status: number, code: string, path: string, message: string, readonly lease?: ActiveLease) {
    super(message)
    this.status = status
    this.code = code
    this.path = path
  }
}

async function parseErrorDetail(response: Response): Promise<{ code: string, path: string, lease?: ActiveLease }> {
  try {
    const body = await response.json()
    return {
      code: typeof body?.error?.code === "string" ? body.error.code : "",
      path: typeof body?.error?.path === "string" ? body.error.path : "",
      lease: body?.lease,
    }
  } catch {
    return { code: "", path: "" }
  }
}

function conflictMessage(code: string): string {
  switch (code) {
    case "lease_held":
      return "Another session holds an edit lock. Wait for release or expiry and try again."
    case "stale_lease":
      return "The lock expired or changed. Retry to check the current lock."
    case "version_conflict":
      return "Version conflict: this Entry changed elsewhere. Refresh to load the latest version."
    case "duplicate_slug":
      return "Another sibling Entry already uses that slug. Choose a different slug."
    case "tree_cycle":
      return "Cannot move an Entry into itself or one of its descendants."
    case "published_branch":
      return "Cannot move or archive a branch containing a published Entry."
    case "entry_archived":
      return "This Entry or target parent is archived."
    case "entry_has_children":
      return "Cannot archive an Entry that still has active child Entries."
    case "entry_referenced":
      return "Cannot archive an Entry while another active Entry references it."
    case "cannot_modify_root":
      return "The Space root Entry cannot be moved or archived."
    default:
      return "This Entry changed elsewhere or conflicts with the current tree state. Refresh and try again."
  }
}

export function entriesClient(token: string, session: AbortSignal, unauthorized: () => void) {
  async function requestJson<T>(
    path: string,
    signal: AbortSignal,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
    body?: object,
  ): Promise<T> {
    const combined = AbortSignal.any([session, signal])
    const response = await managementRequest(token, combined, path, body, method)
    combined.throwIfAborted()
    if (response.ok) return response.json()

    const { code, path: errorPath, lease } = await parseErrorDetail(response)
    switch (response.status) {
      case 401:
        unauthorized()
        throw new EntriesError(401, code || "unauthorized", errorPath, "Sign in again.")
      case 403:
        if (code === "field_forbidden") {
          throw new EntriesError(
            403,
            code,
            errorPath,
            errorPath
              ? `Permission denied for field at ${errorPath}. Reload permissions or revert protected fields.`
              : "Permission denied for one or more protected fields.",
          )
        }
        throw new EntriesError(
          403,
          code || "forbidden",
          errorPath,
          "Permission denied. You do not have permission for this action.",
        )
      case 404:
        throw new EntriesError(
          404,
          code || "not_found",
          errorPath,
          "This Entry is unavailable or you do not have access to it.",
        )
      case 409:
        throw new EntriesError(409, code || "conflict", errorPath, conflictMessage(code), lease)
      case 422:
        throw new EntriesError(
          422,
          code || "unprocessable_entity",
          errorPath,
          errorPath
            ? `Validation failed (${code || "invalid"} at ${errorPath}). Check the entered values.`
            : `Validation failed (${code || "invalid"}). Check the entered values.`,
        )
      case 400:
        if (code === "invalid_position") {
          throw new EntriesError(400, code, errorPath, "Sibling position is out of date. Refresh and try again.")
        }
        throw new EntriesError(
          400,
          code || "bad_request",
          errorPath,
          errorPath
            ? `Invalid input at ${errorPath}. Check the entered values.`
            : "Check your input and try again.",
        )
      case 429:
        throw new EntriesError(429, code || "rate_limited", errorPath, "Too many requests. Wait five seconds and try again.")
      default:
        throw new EntriesError(
          response.status,
          code || "internal_error",
          errorPath,
          "The service could not complete the request. Refresh and try again.",
        )
    }
  }

  function listChildren(
    params: { parent_id?: string | null, include_archived?: boolean, limit?: number, offset?: number },
    signal: AbortSignal,
  ): Promise<EntryPage> {
    const qs = new URLSearchParams({
      limit: String(params.limit ?? 50),
      offset: String(params.offset ?? 0),
    })
    if (params.parent_id) qs.set("parent_id", params.parent_id)
    if (params.include_archived) qs.set("include_archived", "true")
    return requestJson<EntryPage>(`entries?${qs}`, signal)
  }

  function getEntry(id: string, signal: AbortSignal): Promise<EntryDetail> {
    return requestJson<EntryDetail>(`entries/${encodeURIComponent(id)}`, signal)
  }

  const leasePath = (id: string) => `entries/${encodeURIComponent(id)}/lease`

  function getLease(id: string, signal: AbortSignal) {
    return requestJson<LeaseStatus>(leasePath(id), signal)
  }

  function claimLease(id: string, signal: AbortSignal, generation?: string) {
    return requestJson<ActiveLease>(leasePath(id), signal, "POST", generation ? { lease_generation: generation } : {})
  }

  function overrideLease(id: string, signal: AbortSignal) {
    return requestJson<LeaseStatus>(leasePath(id) + "/override", signal, "POST", {})
  }

  function releaseLease(id: string, generation: string) {
    // Teardown aborts the session signal first. This bounded cleanup must survive
    // pagehide and must never sign out a subsequent session on a late 401.
    void managementRequest(token, AbortSignal.timeout(5000), leasePath(id),
      { lease_generation: generation }, "DELETE").catch(() => {})
  }

  function createEntry(payload: CreateEntryPayload, signal: AbortSignal): Promise<EntryDetail> {
    return requestJson<EntryDetail>("entries", signal, "POST", payload)
  }

  function saveDraft(id: string, payload: SaveDraftPayload, signal: AbortSignal): Promise<EntryDetail> {
    return requestJson<EntryDetail>(`entries/${encodeURIComponent(id)}/draft`, signal, "PUT", payload)
  }

  function moveEntry(id: string, payload: MoveEntryPayload, signal: AbortSignal): Promise<EntryDetail> {
    return requestJson<EntryDetail>(`entries/${encodeURIComponent(id)}/move`, signal, "POST", payload)
  }

  function archiveEntry(id: string, expected_version: number, signal: AbortSignal): Promise<EntryDetail> {
    return requestJson<EntryDetail>(`entries/${encodeURIComponent(id)}/archive`, signal, "POST", { expected_version })
  }

  function revisionsPath(id: string) {
    return `entries/${encodeURIComponent(id)}/revisions`
  }

  function listRevisions(id: string, cursor: string | undefined, signal: AbortSignal) {
    const query = new URLSearchParams({ limit: "10" })
    if (cursor) query.set("cursor", cursor)
    return requestJson<RevisionPage>(`${revisionsPath(id)}?${query}`, signal)
  }

  function getRevision(id: string, revision: string, signal: AbortSignal) {
    return requestJson<RevisionDetail>(`${revisionsPath(id)}/${encodeURIComponent(revision)}`, signal)
  }

  function compareRevisions(id: string, from: string, to: string, signal: AbortSignal) {
    const query = new URLSearchParams({ from, to })
    return requestJson<RevisionDiff>(`${revisionsPath(id)}/diff?${query}`, signal)
  }

  function restoreDraft(entry: EntryDetail, revision: string, signal: AbortSignal) {
    return requestJson<EntryDetail>(`${revisionsPath(entry.id)}/${encodeURIComponent(revision)}/restore`,
      signal, "POST", { expected_version: entry.version })
  }

  function changePublication(entry: EntryDetail, action: "publish" | "withdraw", signal: AbortSignal) {
    return requestJson<EntryDetail>(`entries/${encodeURIComponent(entry.id)}/${action}`, signal, "POST", {
      expected_version: entry.version,
      revision_id: action === "publish" ? entry.draft_revision_id : entry.published_revision_id,
    })
  }

  return {
    signal: session,
    workflow: workflowClient(requestJson),
    previewDestinations: (id: string, signal: AbortSignal) =>
      requestJson<PreviewDestination[]>(`entries/${encodeURIComponent(id)}/preview-destinations`, signal),
    issuePreview: (id: string, audience: string, source: PreviewSource, signal: AbortSignal) =>
      requestJson<PreviewGrant>(`entries/${encodeURIComponent(id)}/previews`, signal, "POST", { audience, ...source }),
    revokePreview: (id: string, grantId: string, signal: AbortSignal) =>
      requestJson<{ revoked_at_ms: number }>(
        `entries/${encodeURIComponent(id)}/previews/${encodeURIComponent(grantId)}`, signal, "DELETE"),
    listChildren,
    getEntry,
    getLease,
    claimLease,
    overrideLease,
    releaseLease,
    createEntry,
    saveDraft,
    moveEntry,
    archiveEntry,
    listRevisions,
    getRevision,
    compareRevisions,
    restoreDraft,
    changePublication,
  }
}

export type EntriesClient = ReturnType<typeof entriesClient>
