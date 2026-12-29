import { managementRequest } from "./api"

export const actions = {
  admin: "Administer", view_draft: "View drafts", create: "Create", edit_own: "Edit own",
  edit_any: "Edit any", move: "Move", delete: "Delete", publish: "Publish", review: "Review",
  preview: "Preview", audit: "Audit", media: "Manage media",
}

type Action = keyof typeof actions
export type Scope = { kind: "space" | "entry" | "folder", id: string }
export type Powers = { actions: Action[], inherited: Action[], can_edit: boolean }
export type Principal = { id: string, name: string, kind: "user" | "service", disabled: boolean }
type Member = { group_id: string, principal_id: string }
type Grant = { subject: "principal" | "group", id: string, action: Action }
export type Directory = {
  version: number
  groups: { id: string, name: string }[]
  principals: Principal[]
  members: Member[]
  grants: Grant[]
}

export type Change =
  | { route: "groups", value: string }
  | { route: "members", value: Member }
  | { route: "grants", value: Grant }

export class PolicyError extends Error {}

const conflict = "Access changed or the record already exists. Review the current list before trying again."
const limit = 100

export function policyClient(token: string, session: AbortSignal, unauthorized: () => void) {
  async function post<T>(route: string, data: object, signal: AbortSignal): Promise<T> {
    const request = AbortSignal.any([session, signal])
    const response = await managementRequest(token, request, "policy/" + route, data)
    request.throwIfAborted()
    if (response.ok) return response.json()
    switch (response.status) {
      case 401:
        unauthorized()
        throw new PolicyError("Sign in again.")
      case 403:
        throw new PolicyError("Permission denied. Check your current access or ask a Space administrator.")
      case 404:
        throw new PolicyError("That record is unavailable. Check the current list.")
      case 409:
        if ((await response.json()).error?.code === "last_admin") {
          throw new PolicyError("The last administrator cannot be removed. Give another active user Space administration first.")
        }
        throw new PolicyError(conflict)
      case 400:
        throw new PolicyError("Check the selected scope and values. Group names must be 1–128 UTF-8 bytes.")
      case 429:
        throw new PolicyError("Too many requests. Wait five seconds and refresh access.")
      default:
        throw new PolicyError("The service could not complete the request. Refresh access before retrying.")
    }
  }

  async function visibleTargets(
    kind: "entry" | "folder",
    action: "admin" | "view_draft" | "media",
    signal: AbortSignal,
  ): Promise<string[]> {
    const ids = new Set<string>()
    for (let offset = 0; ; offset += limit) {
      const page = await post<string[]>("targets", { kind, action, limit, offset }, signal)
      for (const id of page) ids.add(id)
      if (page.length < limit) return Array.from(ids)
    }
  }

  async function targets(kind: "entry" | "folder", signal: AbortSignal) {
    const ids = await visibleTargets(kind, "admin", signal)
    return ids.map(id => ({ kind, id }))
  }

  async function directory(scope: Scope, signal: AbortSignal) {
    const result: Directory = { version: 0, groups: [], principals: [], members: [], grants: [] }
    for (let offset = 0; ; offset += limit) {
      const page = await post<Directory>("directory", { scope, limit, offset }, signal)
      if (offset && result.version !== page.version) throw new PolicyError(conflict)
      result.version = page.version
      result.principals.push(...page.principals)
      result.groups.push(...page.groups)
      result.members.push(...page.members)
      result.grants.push(...page.grants)
      if (Math.max(page.principals.length, page.groups.length, page.members.length, page.grants.length) < limit) {
        return result
      }
    }
  }

  return {
    targets,
    visibleTargets,
    directory,
    capabilities: (scope: Scope, principal_id: string, signal: AbortSignal) =>
      post<Powers>("capabilities", { scope, principal_id }, signal),
    canMove: (source_id: string, destination_id: string, signal: AbortSignal) =>
      post<boolean>("can-move", { source_id, destination_id }, signal),
    change: (scope: Scope, version: number, { route, value }: Change, add: boolean, signal: AbortSignal) =>
      post<{ id: string, version: number }>(route, { scope, version, add, value }, signal),
  }
}

export type Policy = ReturnType<typeof policyClient>
